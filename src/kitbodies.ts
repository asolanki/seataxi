import * as THREE from 'three';
import type { BreakSpec } from './breakaway';
import { ParkProp, parkPropParts } from './parkprops';
import { Group } from './scenerykit';
import { StreetProp, streetPropParts } from './streetprops';

/**
 * What each park and street kit (`Group.Park`/`Group.Street` + key) is to the taxi, measured from
 * the kit's own parts so the body always matches what the scenery draws: its footprint (the parts
 * low enough for the body to reach), its height and its main colour. Light kits break away like
 * lamp posts (src/breakaway.ts), heavy or built-in ones are solid (Surroundings keeps colliders on
 * the nearest ones), and wall-mounted ones are out of reach.
 */
export interface KitBody {
  /** What a near miss says it was. */
  label: string;
  /** Footprint in the kit's frame at scale 1 (+z its front): centre and half extents (m). */
  cx: number;
  cz: number;
  hx: number;
  hz: number;
  /** Top of the kit at scale 1 (m). */
  height: number;
  /** Breaks away like this (stand-in sized per instance), or null: solid. */
  spec: BreakSpec | null;
}

/** Parts above this (m over the kit's ground) pass over the taxi's body: a lantern's crossarm, a stop's flag. */
const BODY_TOP = 1.5;
/** A breakable kit this slim (footprint half extent, m) tumbles as a cylinder, else as a box. */
const POLE = 0.2;

/** How a kind behaves: a breakable one's share of the taxi's speed and its mass (kg); none of either is solid. */
interface Rule {
  label: string;
  cost?: number;
  mass?: number;
}

/** By StreetProp; null: out of the taxi's reach (a door in its wall, a globe on a cornice). */
const STREET: (Rule | null)[] = [];
STREET[StreetProp.Rack] = { label: 'bike rack', cost: 0.03, mass: 30 };
STREET[StreetProp.PedLamp] = { label: 'lantern', cost: 0.06, mass: 120 };
STREET[StreetProp.Bollard] = { label: 'bollard', cost: 0.05, mass: 60 };
STREET[StreetProp.Planter] = { label: 'planter' };
STREET[StreetProp.PayStation] = { label: 'pay station', cost: 0.05, mass: 90 };
STREET[StreetProp.Mailbox] = { label: 'mailbox', cost: 0.05, mass: 70 };
STREET[StreetProp.StopSign] = { label: 'bus stop', cost: 0.03, mass: 15 };
STREET[StreetProp.Shelter] = { label: 'bus shelter' };
STREET[StreetProp.PedSignal] = { label: 'walk signal', cost: 0.06, mass: 80 };
STREET[StreetProp.Cabinet] = { label: 'signal cabinet' };
STREET[StreetProp.InfoBoard] = { label: 'map board' };
STREET[StreetProp.Rail] = { label: 'leaning rail' };
STREET[StreetProp.Door] = null;
STREET[StreetProp.Clock] = { label: 'street clock' };
STREET[StreetProp.Busker] = { label: 'busker' };
STREET[StreetProp.Globe] = null;
STREET[StreetProp.Stall] = { label: 'market stall' };

/** By ParkProp. */
const PARK: (Rule | null)[] = [];
PARK[ParkProp.Bench] = { label: 'bench', cost: 0.05, mass: 60 };
PARK[ParkProp.Table] = { label: 'picnic table', cost: 0.07, mass: 90 };
PARK[ParkProp.Grill] = { label: 'grill', cost: 0.03, mass: 35 };
PARK[ParkProp.Bubbler] = { label: 'drinking fountain' };
PARK[ParkProp.Globe] = { label: 'lantern', cost: 0.06, mass: 100 };
PARK[ParkProp.Swings] = { label: 'swings' };
PARK[ParkProp.Tower] = { label: 'play structure' };
PARK[ParkProp.Rider] = { label: 'spring rider' };
PARK[ParkProp.Hoop] = { label: 'hoop' };
PARK[ParkProp.Goal] = { label: 'goal' };
PARK[ParkProp.Net] = { label: 'net' };
PARK[ParkProp.Backstop] = { label: 'backstop' };
PARK[ParkProp.Chess] = { label: 'chess table' };
PARK[ParkProp.Boulder] = { label: 'boulder' };

/** By group (sparse): undefined until measured, null when out of reach. */
const bodies: (KitBody | null | undefined)[] = [];
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();

/** Kit `group`'s body (measured once per group), or null when the taxi cannot touch it. */
export function kitBody(group: number): KitBody | null {
  let body = bodies[group];
  if (body === undefined) body = bodies[group] = measure(group);
  return body;
}

function measure(group: number): KitBody | null {
  const street = group >= Group.Street;
  const key = group - (street ? Group.Street : Group.Park);
  const rule = (street ? STREET : PARK)[key >> 3];
  if (!rule) return null;
  const parts = street ? streetPropParts(key) : parkPropParts(key);
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, top = 0;
  let color = parts[0].color;
  let most = -1;
  for (const { geo, color: partColor } of parts) {
    const p = geo.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < p.count; i++) {
      const y = p.getY(i);
      top = Math.max(top, y);
      if (y > BODY_TOP) continue;
      const x = p.getX(i), z = p.getZ(i);
      x0 = Math.min(x0, x); x1 = Math.max(x1, x);
      z0 = Math.min(z0, z); z1 = Math.max(z1, z);
    }
    // The colour covering the most surface is the stand-in's.
    let area = 0;
    const index = geo.index;
    const n = index ? index.count : p.count;
    for (let t = 0; t + 2 < n; t += 3) {
      const ia = index ? index.getX(t) : t, ib = index ? index.getX(t + 1) : t + 1, ic = index ? index.getX(t + 2) : t + 2;
      _a.fromBufferAttribute(p, ia);
      _b.fromBufferAttribute(p, ib).sub(_a);
      _c.fromBufferAttribute(p, ic).sub(_a);
      area += _b.cross(_c).length() / 2;
    }
    if (area > most) {
      most = area;
      color = partColor;
    }
    geo.dispose();
  }
  if (!(x1 >= x0)) return null; // nothing low enough to hit
  const hx = (x1 - x0) / 2, hz = (z1 - z0) / 2;
  const spec: BreakSpec | null = rule.cost === undefined ? null : {
    radius: Math.min(hx, hz),
    cost: rule.cost,
    height: top,
    thick: Math.max(hx, hz),
    color: `#${color.getHexString()}`,
    mass: rule.mass!,
    box: Math.max(hx, hz) > POLE ? { width: hx * 2, depth: hz * 2 } : undefined,
  };
  return { label: rule.label, cx: (x0 + x1) / 2, cz: (z0 + z1) / 2, hx, hz, height: top, spec };
}
