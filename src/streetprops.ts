import * as THREE from 'three';
import { ball, box, Kit, post, rod, type PropPart } from './parkprops';

/**
 * Street furniture kits drawn from the City's inventories and OSM (scripts/lib/streetscape.ts
 * places them): bike racks, pedestrian lights, bollards, planters, pay stations, mailboxes, bus
 * stops and shelters, pedestrian signals, cabinets, wayfinding boards, leaning rails and doors.
 * Like the park kits, the build writes `[kind, x, y, z, yaw, variant]` tuples and the scenery draws
 * group `Group.Street + streetPropKey(kind, variant)` instanced. A kit's front is +z (toward the
 * street, or out of the wall for a door) and its origin sits on the ground.
 */
export const enum StreetProp {
  Rack = 0, PedLamp = 1, Bollard = 2, Planter = 3, PayStation = 4, Mailbox = 5, StopSign = 6, Shelter = 7,
  PedSignal = 8, Cabinet = 9, InfoBoard = 10, Rail = 11, Door = 12, Clock = 13, Busker = 14, Globe = 15, Stall = 16,
}
const LAST = StreetProp.Stall;

const c = (hex: string) => new THREE.Color(hex);
const GALVANIZED = c('#9aa1a6');
const BLACK = c('#24272a');
const IRON_GREEN = c('#2c3a33');
const LAMP_GLASS = c('#f3e2b0');
const CONCRETE = c('#b9b5ab');
const SHRUB = c('#4f7a3c');
const SOIL = c('#4a3b2c');
const PAY_GREY = c('#4b5157');
const PAY_BLUE = c('#2f5fa8');
const USPS_BLUE = c('#2c4e8c');
const METRO_BLUE = c('#1f3f74');
const SIGN_WHITE = c('#eeeeea');
const METRO_YELLOW = c('#e8b82a');
const SHELTER_FRAME = c('#3b3a36');
const SHELTER_GLASS = c('#a9bcc0');
const CABINET = c('#a3a69c');
const WALK_ORANGE = c('#f08a2a');
const WOOD = c('#8a6038');
const DOOR_FRAME = c('#2b2a28');
const DOOR_GLASS = c('#4a5a60');
const CLOCK_FACE = c('#f2efe2');

/** Inverted-U hoops (SDOT's standard rack), `n` of them 0.9 m apart. */
function rack(n: number): PropPart[] {
  const k = new Kit();
  for (let i = 0; i < n; i++) {
    const x = (i - (n - 1) / 2) * 0.9;
    k.add(rod([x, 0, -0.3], [x, 0.78, -0.3], 0.03), GALVANIZED).add(rod([x, 0, 0.3], [x, 0.78, 0.3], 0.03), GALVANIZED);
    k.add(rod([x, 0.78, -0.3], [x, 0.86, -0.18], 0.03), GALVANIZED).add(rod([x, 0.78, 0.3], [x, 0.86, 0.18], 0.03), GALVANIZED);
    k.add(rod([x, 0.86, -0.18], [x, 0.86, 0.18], 0.03), GALVANIZED);
  }
  return k.build();
}

/** A pedestrian post-top light (SCL poles under 20 ft): a fluted black post and a lantern that glows. */
function pedLamp(historic: boolean): PropPart[] {
  const k = new Kit();
  const color = historic ? BLACK : IRON_GREEN;
  k.add(post(0.16, 0.13, 0.5, 0, 0, 0, 8), color).add(post(0.075, 0.06, 3.6, 0, 0.5, 0, 8), color);
  if (historic) {
    // The Market's acorn globes: three lanterns on a crossarm.
    k.add(rod([-0.55, 4.0, 0], [0.55, 4.0, 0], 0.035), color);
    for (const x of [-0.55, 0, 0.55]) {
      k.add(post(0.1, 0.1, 0.08, x, 4.02, 0, 8), color);
      k.add(ball(0.17, 0.24, 0.17, x, 4.33, 0, 8), LAMP_GLASS, true);
      k.add(post(0.05, 0.01, 0.12, x, 4.55, 0, 6), color);
    }
  } else {
    k.add(post(0.12, 0.2, 0.12, 0, 4.1, 0, 8), color);
    k.add(post(0.2, 0.15, 0.42, 0, 4.22, 0, 8), LAMP_GLASS, true);
    k.add(post(0.24, 0.04, 0.22, 0, 4.64, 0, 8), color);
  }
  return k.build();
}

function bollard(): PropPart[] {
  const k = new Kit();
  k.add(post(0.11, 0.1, 0.9, 0, 0, 0, 8), BLACK).add(ball(0.1, 0.06, 0.1, 0, 0.9, 0, 8), BLACK);
  k.add(post(0.105, 0.105, 0.05, 0, 0.72, 0, 8), SIGN_WHITE);
  return k.build();
}

function planter(): PropPart[] {
  const k = new Kit();
  k.add(box(1.4, 0.6, 0.7, 0, 0.3, 0), CONCRETE).add(box(1.3, 0.05, 0.6, 0, 0.6, 0), SOIL);
  k.add(ball(0.42, 0.32, 0.3, -0.32, 0.75, 0, 7), SHRUB).add(ball(0.4, 0.36, 0.3, 0.3, 0.78, 0.02, 7), SHRUB);
  return k.build();
}

/** SDOT's pay station: a grey cabinet on a plinth with the blue "Pay Here" header, screen toward the walk (-z). */
function payStation(): PropPart[] {
  const k = new Kit();
  k.add(box(0.38, 0.5, 0.3, 0, 0.25, 0), PAY_GREY).add(box(0.42, 0.85, 0.34, 0, 0.92, 0), PAY_GREY);
  k.add(box(0.44, 0.2, 0.36, 0, 1.45, 0), PAY_BLUE);
  k.add(box(0.2, 0.16, 0.02, 0, 1.1, -0.18), BLACK);
  return k.build();
}

function mailbox(): PropPart[] {
  const k = new Kit();
  for (const x of [-0.2, 0.2]) for (const z of [-0.2, 0.2]) k.add(box(0.05, 0.3, 0.05, x, 0.15, z), USPS_BLUE);
  k.add(box(0.5, 0.75, 0.5, 0, 0.67, 0), USPS_BLUE);
  k.add(new THREE.CylinderGeometry(0.25, 0.25, 0.5, 10, 1, false, 0, Math.PI).rotateZ(Math.PI / 2).rotateY(Math.PI / 2).translate(0, 1.04, 0), USPS_BLUE);
  return k.build();
}

/** A King County Metro stop flag on its pole; with a shelter the flag stands beside it. */
function stopSign(): PropPart[] {
  const k = new Kit();
  k.add(post(0.04, 0.04, 3.1, 0, 0, 0), GALVANIZED);
  k.add(box(0.46, 0.18, 0.03, 0.26, 2.85, 0), METRO_BLUE).add(box(0.46, 0.52, 0.03, 0.26, 2.5, 0), SIGN_WHITE);
  k.add(box(0.46, 0.08, 0.035, 0.26, 2.2, 0), METRO_YELLOW);
  return k.build();
}

/** A Metro shelter: glass back and ends on a dark frame, flat roof, bench inside; open side to the street (+z). */
function shelter(): PropPart[] {
  const k = new Kit();
  const w = 3.6, d = 1.5, h = 2.5;
  for (const x of [-w / 2, w / 2]) for (const z of [-d / 2, d / 2]) k.add(box(0.08, h, 0.08, x, h / 2, z), SHELTER_FRAME);
  k.add(box(w + 0.3, 0.1, d + 0.3, 0, h + 0.05, 0.05), SHELTER_FRAME);
  k.add(box(w, h - 0.3, 0.03, 0, h / 2 + 0.05, -d / 2), SHELTER_GLASS);
  for (const x of [-w / 2, w / 2]) k.add(box(0.03, h - 0.3, d * 0.7, x, h / 2 + 0.05, -d * 0.15), SHELTER_GLASS);
  k.add(box(w * 0.7, 0.05, 0.38, 0, 0.46, -d / 2 + 0.3), WOOD).add(box(0.06, 0.44, 0.3, 0, 0.22, -d / 2 + 0.3), SHELTER_FRAME);
  k.add(box(0.9, 0.3, 0.04, -w / 2 + 0.6, h - 0.25, -d / 2 + 0.03), METRO_BLUE);
  return k.build();
}

/** A pedestrian signal on its own post: two heads facing the crossings, the walk hand lit. */
function pedSignal(): PropPart[] {
  const k = new Kit();
  k.add(post(0.07, 0.06, 3.0, 0, 0, 0), SHELTER_FRAME);
  k.add(box(0.36, 0.36, 0.22, 0, 2.6, 0.18), BLACK).add(box(0.28, 0.28, 0.02, 0, 2.6, 0.3), WALK_ORANGE, true);
  k.add(box(0.22, 0.36, 0.36, 0.18, 2.6, 0), BLACK).add(box(0.02, 0.28, 0.28, 0.3, 2.6, 0), WALK_ORANGE, true);
  k.add(box(0.12, 0.16, 0.08, 0, 1.05, 0.08), METRO_YELLOW);
  return k.build();
}

function cabinet(): PropPart[] {
  const k = new Kit();
  k.add(box(0.9, 0.1, 0.55, 0, 0.05, 0), CONCRETE).add(box(0.8, 1.3, 0.48, 0, 0.75, 0), CABINET);
  return k.build();
}

/** Seattle's black wayfinding monolith: map panel on both faces. */
function infoBoard(): PropPart[] {
  const k = new Kit();
  k.add(box(0.7, 2.2, 0.18, 0, 1.1, 0), BLACK);
  for (const z of [-0.095, 0.095]) k.add(box(0.56, 1.1, 0.01, 0, 1.25, z), SIGN_WHITE);
  return k.build();
}

function rail(): PropPart[] {
  const k = new Kit();
  for (const x of [-0.9, 0.9]) k.add(post(0.035, 0.035, 1.05, x, 0, 0), GALVANIZED);
  k.add(box(2.0, 0.05, 0.3, 0, 1.08, 0), WOOD);
  return k.build();
}

/** A storefront or lobby door set in the wall: frame, glass door, transom; `double` is a pair. */
function door(double: boolean): PropPart[] {
  const k = new Kit();
  const w = double ? 1.9 : 1.05;
  k.add(box(w + 0.24, 0.16, 0.12, 0, 2.5, 0.03), DOOR_FRAME);
  for (const x of [-(w / 2 + 0.06), w / 2 + 0.06]) k.add(box(0.12, 2.5, 0.12, x, 1.25, 0.03), DOOR_FRAME);
  k.add(box(w, 2.2, 0.04, 0, 1.1, 0), DOOR_GLASS).add(box(w, 0.22, 0.04, 0, 2.31, 0), DOOR_GLASS);
  k.add(box(w, 0.06, 0.05, 0, 2.2, 0.01), DOOR_FRAME);
  if (double) k.add(box(0.05, 2.2, 0.05, 0, 1.1, 0.01), DOOR_FRAME);
  k.add(box(w + 0.3, 0.05, 0.4, 0, 0.025, 0.2), CONCRETE);
  return k.build();
}

/** A post clock: green column, round two-faced head. */
function clock(): PropPart[] {
  const k = new Kit();
  k.add(post(0.2, 0.14, 0.6, 0, 0, 0, 10), IRON_GREEN).add(post(0.1, 0.1, 3.0, 0, 0.6, 0, 10), IRON_GREEN);
  k.add(new THREE.CylinderGeometry(0.42, 0.42, 0.2, 16).rotateX(Math.PI / 2).translate(0, 3.85, 0), IRON_GREEN);
  for (const z of [-0.105, 0.105]) k.add(new THREE.CylinderGeometry(0.36, 0.36, 0.01, 16).rotateX(Math.PI / 2).translate(0, 3.85, z), CLOCK_FACE, true);
  return k.build();
}

/** A busker: a seated guitarist on a crate with an open case (Market street life, static). */
function busker(variant: number): PropPart[] {
  const k = new Kit();
  const shirt = [c('#7a3a2e'), c('#2f5a7a'), c('#5a6a2f'), c('#6a4a7a')][variant & 3];
  k.add(box(0.45, 0.42, 0.35, 0, 0.21, -0.1), WOOD);
  k.add(box(0.38, 0.55, 0.24, 0, 0.72, -0.1), shirt).add(ball(0.11, 0.13, 0.11, 0, 1.12, -0.1, 8), c('#c99a76'));
  k.add(box(0.36, 0.14, 0.42, 0, 0.5, 0.1), c('#3a3f4a'));
  k.add(box(0.12, 0.42, 0.12, -0.1, 0.21, 0.3), c('#3a3f4a')).add(box(0.12, 0.42, 0.12, 0.1, 0.21, 0.3), c('#3a3f4a'));
  k.add(box(0.5, 0.12, 0.08, 0.08, 0.75, 0.1, 0, 0, 0.5), c('#a8743c'));
  k.add(box(0.9, 0.08, 0.35, 0.1, 0.04, 0.75), BLACK).add(box(0.8, 0.02, 0.28, 0.1, 0.09, 0.75), c('#8a2a3a'));
  return k.build();
}

/** A globe light on a short bracket out of a wall (+z is out of the wall): the Market's cornice strings. */
function globe(): PropPart[] {
  const k = new Kit();
  k.add(rod([0, 0, 0], [0, 0, 0.32], 0.02), BLACK).add(post(0.06, 0.06, 0.05, 0, -0.02, 0.34, 8), BLACK);
  k.add(ball(0.16, 0.16, 0.16, 0, 0.17, 0.34, 8), LAMP_GLASS, true);
  return k.build();
}

const STALL_TABLE = c('#5a4630');
const STALL_CRATE = c('#9a7a4e');
const STALL_ICE = c('#e8eef0');
const STALL_BUCKET = c('#3f4a45');
const STALL_CARD = c('#f4f1e6');
const STALL_GOODS = {
  produce: ['#c8322a', '#e0782a', '#e8c23a', '#6fa83a', '#3f7a2e', '#8a2f5a', '#d9a14a', '#b8d04a'].map(c),
  fish: ['#9aa6ae', '#c8706a', '#b8c0c4', '#e09a7a', '#7a8a94'].map(c),
  flowers: ['#e84a6a', '#f0d03a', '#f28a2a', '#c84ab0', '#ffffff', '#7a5ad8', '#e8322e', '#f6a8c0'].map(c),
};

/**
 * A market stall (scripts/lib/hero.ts): a table on four legs sloping down to the street (+z), its
 * goods in rows. Variants 0-3 are produce crates, 4-5 fish on ice, 6-7 buckets of flowers, each
 * with its own arrangement of the goods' colours.
 */
function stall(variant: number): PropPart[] {
  const k = new Kit();
  let seed = 7 + variant * 131;
  const next = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296);
  const goods = variant < 4 ? STALL_GOODS.produce : variant < 6 ? STALL_GOODS.fish : STALL_GOODS.flowers;
  const pick = () => goods[Math.floor(next() * goods.length)];
  for (const u of [-0.85, 0.85]) for (const w of [-0.4, 0.4]) k.add(box(0.06, 0.84, 0.06, u, 0.42, w), STALL_TABLE);
  if (variant >= 6) {
    for (let row = 0; row < 2; row++) {
      for (let i = 0; i < 5; i++) {
        const u = -0.76 + i * 0.38, w = 0.22 - row * 0.44, h = 0.86 + row * 0.22;
        k.add(box(0.26, 0.3, 0.26, u, h, w), STALL_BUCKET).add(box(0.34, 0.26, 0.34, u, h + 0.26, w), pick());
      }
    }
  } else if (variant >= 4) {
    k.add(box(1.9, 0.12, 1.0, 0, 0.92, 0, 0.18), STALL_ICE);
    for (let i = 0; i < 6; i++) {
      const u = -0.75 + i * 0.3;
      k.add(box(0.16, 0.1, 0.62, u, 1.0, (next() - 0.5) * 0.5, 0.18), pick());
      if (i % 2 === 0) k.add(box(0.14, 0.1, 0.01, u, 1.08, 0.48, 0.18), STALL_CARD);
    }
  } else {
    k.add(box(1.9, 0.06, 1.0, 0, 0.88, 0, 0.2), STALL_TABLE);
    for (let row = 0; row < 3; row++) {
      for (let i = 0; i < 5; i++) {
        const u = -0.76 + i * 0.38, w = 0.32 - row * 0.32;
        k.add(box(0.34, 0.12, 0.28, u, 0.97 + row * 0.07, w, 0.2), STALL_CRATE).add(box(0.3, 0.08, 0.24, u, 1.05 + row * 0.07, w, 0.2), pick());
      }
      if (next() < 0.5) k.add(box(0.12, 0.08, 0.01, -0.76 + Math.floor(next() * 5) * 0.38, 1.18 + row * 0.07, 0.32 - row * 0.32, 0.2), STALL_CARD);
    }
  }
  return k.build();
}

/** The kit a placed street prop draws as: `kind * 8 + variant`, or null for a kind this client lacks. */
export function streetPropKey(kind: number, variant: number): number | null {
  if (!Number.isInteger(kind) || kind < 0 || kind > LAST) return null;
  const v = Math.max(0, Math.min(7, Math.round(variant)));
  switch (kind) {
    case StreetProp.Rack: return kind * 8 + Math.max(1, Math.min(4, v));
    case StreetProp.PedLamp:
    case StreetProp.Door: return kind * 8 + (v & 1);
    case StreetProp.Busker: return kind * 8 + (v & 3);
    case StreetProp.Stall: return kind * 8 + v;
    default: return kind * 8;
  }
}

/** The merged parts (one per colour) of a kit (`streetPropKey`). */
export function streetPropParts(key: number): PropPart[] {
  const v = key & 7;
  switch (key >> 3) {
    case StreetProp.Rack: return rack(v);
    case StreetProp.PedLamp: return pedLamp(v === 1);
    case StreetProp.Bollard: return bollard();
    case StreetProp.Planter: return planter();
    case StreetProp.PayStation: return payStation();
    case StreetProp.Mailbox: return mailbox();
    case StreetProp.StopSign: return stopSign();
    case StreetProp.Shelter: return shelter();
    case StreetProp.PedSignal: return pedSignal();
    case StreetProp.Cabinet: return cabinet();
    case StreetProp.InfoBoard: return infoBoard();
    case StreetProp.Rail: return rail();
    case StreetProp.Door: return door(v === 1);
    case StreetProp.Clock: return clock();
    case StreetProp.Busker: return busker(v);
    case StreetProp.Stall: return stall(v);
    default: return globe();
  }
}
