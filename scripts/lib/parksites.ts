/**
 * Hand-built park sites. Each one stands at its OSM geometry (ids in the comments) and carries
 * the details a local would name, with the source beside them. Positions come from OSM where OSM
 * has them (paths, lawns, benches, artwork nodes) and from the park's own plans and published
 * dimensions where it does not. A missing outline skips only that site.
 */
import * as THREE from 'three';
import { pointInRing, sampleGrid, type Ring } from './mapdata.ts';
import { blockText } from './landmarks.ts';
import { claimPaths, ellipse, Frame, nodeAt, offset, paverFloor, plantingBed, ringOf, rounded, seatStep } from './parkbeds.ts';
import { fillPolygon, hex, Kit, tint } from './parkgeo.ts';
import { type ParkContext, markRing } from './parktypes.ts';
import { buildHillSites } from './parksiteshill.ts';
import { buildSmallParkSites } from './parksitessmall.ts';
import { buildDowntownSites } from './parksitesdowntown.ts';

// ---------- First Hill Park ----------
// 1201 University St at Minor Ave (OSM way 52128532), the old side yard of the Stimson-Green
// Mansion; rebuilt 2020-21 after Site Workshop's plan, opened January 2021. What stands there:
//   - the Commons lawn, framed on its east and south edges by a curving concrete "seat step"
//   - a floor of herringbone permeable pavers (gray, charcoal and rust tones) with planted beds,
//     three raised beds along the Stimson-Green side between the picnic tables and grills
//   - Georgia and Randy Gerber's bronze: a wingback chair, an ottoman with a bear cub, and a
//     standing cub (Johnnie and Irish, after the Stimson family's 1906 orphans), near University St
//   - the "First Hill Park" sign, a brown board with a rainbow band, at the Minor Ave corner
// Sources: https://www.seattle.gov/parks/parks/first-hill-park, https://parkways.seattle.gov/2021/02/21/renovated-first-hill-park-opens,
// https://www.siteworkshop.net/firsthillpark (site plan), https://georgiagerber.com/public-art/first-hill-park,
// https://www.capitolhillseattle.com/2021/02/chs-pics-a-visit-to-first-hills-overhauled-park-and-the-neighborhoods-new-bronze-bear-cubs/
const FHP = { park: 52128532, lawn: 1271840584, cornerA: 664245837, cornerB: 9607617868, sculpture: 10051044016, sign: 11810439212 };

const BRONZE = hex('#6c4d2c');
const BRONZE_LIGHT = hex('#8c6a3e');

/** The Edwardian wingback chair, front toward +z. About 1.15 m tall, in cast bronze. */
function wingback(k: Kit) {
  k.box(0, 0.3, 0, 0.8, 0.2, 0.62, BRONZE);
  k.box(0, 0.45, 0.03, 0.76, 0.12, 0.56, BRONZE_LIGHT);
  k.box(0, 0.82, -0.27, 0.74, 0.78, 0.13, BRONZE);
  k.ball(0, 1.2, -0.27, 0.34, 0.1, 0.07, BRONZE, 8);
  for (const s of [-1, 1]) {
    k.box(s * 0.38, 0.8, -0.14, 0.1, 0.62, 0.36, BRONZE);
    k.box(s * 0.41, 0.6, 0.03, 0.12, 0.2, 0.54, BRONZE_LIGHT);
    k.cyl(s * 0.32, -0.24, 0, 0.2, 0.05, 0.035, BRONZE, 6);
    k.cyl(s * 0.32, 0.24, 0, 0.2, 0.05, 0.035, BRONZE, 6);
  }
}

function ottoman(k: Kit) {
  k.box(0, 0.32, 0, 0.66, 0.14, 0.5, BRONZE_LIGHT);
  k.box(0, 0.2, 0, 0.6, 0.12, 0.44, BRONZE);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) k.cyl(sx * 0.27, sz * 0.2, 0, 0.16, 0.045, 0.03, BRONZE, 6);
}

/** A black bear cub standing on its hind legs, facing +z (or, `leaning`, with its paws up on the ottoman). */
function cub(k: Kit, leaning: boolean) {
  if (leaning) {
    k.ball(0, 0.62, -0.02, 0.18, 0.2, 0.3, BRONZE, 8);
    k.ball(0, 0.82, 0.28, 0.14, 0.13, 0.14, BRONZE, 8);
    k.ball(0, 0.78, 0.4, 0.06, 0.05, 0.07, BRONZE_LIGHT, 6);
    for (const s of [-1, 1]) {
      k.ball(s * 0.1, 0.94, 0.26, 0.04, 0.04, 0.03, BRONZE, 5);
      k.box(s * 0.09, 0.52, 0.26, 0.06, 0.07, 0.22, BRONZE);
      k.cyl(s * 0.1, -0.18, 0.4, 0.62, 0.06, 0.045, BRONZE, 6);
    }
    return;
  }
  k.ball(0, 0.5, 0, 0.19, 0.3, 0.17, BRONZE, 8);
  k.ball(0, 0.88, 0.04, 0.14, 0.13, 0.14, BRONZE, 8);
  k.ball(0, 0.85, 0.17, 0.06, 0.05, 0.08, BRONZE_LIGHT, 6);
  for (const s of [-1, 1]) {
    k.ball(s * 0.1, 0.99, 0.03, 0.04, 0.04, 0.03, BRONZE, 5);
    k.rod([s * 0.17, 0.68, 0.04], [s * 0.2, 0.38, 0.14], 0.045, BRONZE, 5);
    k.cyl(s * 0.09, 0.02, 0, 0.28, 0.07, 0.06, BRONZE, 6);
  }
}

/** The park's own sign: a brown board, a white name band over red, orange, green and blue stripes. */
function parkSign(ctx: ParkContext, x: number, z: number, yaw: number, text: string) {
  const y = sampleGrid(ctx.terrain, x, z);
  const k = new Kit(ctx.solids, x, y, z, yaw);
  const brown = hex('#6d4631');
  for (const s of [-1, 1]) k.post(s * 0.46, 0, 0, 0.1, 0.8, 0.1, brown);
  k.box(0, 1.0, 0, 1.12, 0.78, 0.1, brown);
  k.box(0, 1.24, 0.055, 0.98, 0.26, 0.02, hex('#f2efe6'));
  [['#b6483c', 1.02], ['#e0883b', 0.92], ['#4f8a4b', 0.82], ['#2f4f79', 0.72]].forEach(([c, h]) => k.box(0, Number(h), 0.055, 0.98, 0.1, 0.02, hex(c as string)));
  const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
  const front = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
  const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, new THREE.Vector3(0, 1, 0), front));
  const px = 0.0145;
  const width = (text.length * 4 - 1) * px;
  const origin = new THREE.Vector3(x, y + 1.2, z).addScaledVector(right, -width / 2).addScaledVector(front, 0.075);
  blockText(ctx.solids, text, origin, { right, up: new THREE.Vector3(0, 1, 0), q }, px, 0.02, hex('#3a2a22'));
}

function firstHillPark(ctx: ParkContext) {
  const ring = ringOf(ctx, FHP.park);
  const lawn = ringOf(ctx, FHP.lawn);
  const a = nodeAt(ctx, FHP.cornerA);
  const b = nodeAt(ctx, FHP.cornerB);
  if (!ring || !lawn || !a || !b) {
    ctx.log.push('site First Hill Park: outline missing, skipped');
    return;
  }
  claimPaths(ctx, ring);
  // Axes: u runs up University St (from the Minor Ave corner), v across the park toward the mansion.
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const F = new Frame(a[0], a[1], (b[0] - a[0]) / len, (b[1] - a[1]) / len);

  // Planting beds, from the Site Workshop plan reconciled with OSM's benches, tables and grills.
  const beds: Ring[] = [
    F.ring(rounded([[0.5, 0.4], [9.0, 0.4], [0.5, 9.2]], 2)), // the corner bed the lawn's cut corner leaves
    F.ring(rounded([[30.3, 6.2], [32.7, 6.2], [32.7, 12.4], [30.3, 12.4]], 2)), // east bed, behind the bears
    ellipse(...F.at(33.4, 2.5), 2.3, 1.7, Math.atan2(-F.uz, F.ux)), // the oval by the alley
    F.ring(rounded([[0.5, 16.5], [4.7, 16.5], [4.7, 19.2], [0.5, 19.2]], 1)), // raised beds between the tables
    F.ring(rounded([[9.9, 16.5], [15.3, 16.5], [15.3, 19.2], [9.9, 19.2]], 1)),
    F.ring(rounded([[26.2, 16.5], [34.4, 16.5], [34.4, 19.2], [26.2, 19.2]], 1)),
    F.ring(rounded([[0.6, 22.4], [36.4, 22.4], [36.4, 23.1], [0.6, 24.3]], 1)), // the hedge along the mansion's wall
  ];
  const inBed = (x: number, z: number) => beds.some((r) => pointInRing(x, z, r));
  const inLawn = (x: number, z: number) => pointInRing(x, z, lawn);

  // Ground: new sod on the Commons, herringbone pavers everywhere else.
  const sod = hex('#7bad5c');
  fillPolygon(ctx.marks, ctx.terrain, lawn, [], (x, z) => tint(sod, Math.round(x * 3 + z * 5), 0.035), 0.04);
  paverFloor(
    ctx, F, ring, (x, z) => !inLawn(x, z) && !inBed(x, z),
    { a: '#a39e95', b: '#928d85', accents: ['#9b6254', '#6f6c68', '#8a5648'], share: 0.11 },
  );
  markRing(ctx.blocked, lawn);
  beds.forEach((bed, i) => plantingBed(ctx, bed, 100 + i * 7, i === beds.length - 1 ? { spacing: 1.1, size: 0.55 } : { spacing: 1.3, size: 0.38 }));

  // The seat step: lawn edge from the University St side round to Minor Ave, on the plaza side.
  const curve = lawn.slice(0, 10);
  const probe = offset(curve, 1)[4];
  seatStep(ctx, curve, pointInRing(probe[0], probe[1], lawn) ? -1 : 1);

  // The bronze, near the University St entrance: chair behind the ottoman, the standing cub in front.
  const node = nodeAt(ctx, FHP.sculpture);
  if (node) {
    const yaw = F.yaw(-1, 0.25);
    const y = sampleGrid(ctx.terrain, node[0], node[1]);
    const f = [Math.sin(yaw), Math.cos(yaw)];
    const r = [Math.cos(yaw), -Math.sin(yaw)];
    wingback(new Kit(ctx.solids, node[0] - f[0] * 1.15, y, node[1] - f[1] * 1.15, yaw));
    const ott = new Kit(ctx.solids, node[0], y, node[1], yaw);
    ottoman(ott);
    cub(ott, true);
    cub(new Kit(ctx.solids, node[0] + f[0] * 1.0 + r[0] * 0.55, y, node[1] + f[1] * 1.0 + r[1] * 0.55, yaw + Math.PI + 0.5), false);
    markRing(ctx.blocked, ellipse(node[0], node[1], 2.2, 2.2));
  }

  const sign = nodeAt(ctx, FHP.sign);
  if (sign) parkSign(ctx, sign[0], sign[1], Math.atan2(-14.8, -3.2), 'FIRST HILL PARK');
  ctx.log.push('site First Hill Park: lawn, pavers, beds, seat step, bronze bears, sign');
}

export function buildSites(ctx: ParkContext) {
  firstHillPark(ctx);
  buildSmallParkSites(ctx);
  buildDowntownSites(ctx);
  buildHillSites(ctx);
}
