/**
 * Hero records: what is genuinely one of a kind in a place the player sees up close (the Market's
 * bronze pig, its stall rows, the Corner Market's globe strings, the Gum Wall), described as data in
 * scripts/data/hero/<zone>.json with a cited source per item, and drawn by the small general kit
 * below. Positions come from OSM ids (`n<id>` nodes, `w<id>` ways and the corner nodes of a way's
 * wall) or, where OSM has nothing, a [lat, lon] read off the cited photo. A zone can also name a
 * historic district whose pedestrian lanterns take its own globes (scripts/lib/streetscape.ts).
 *
 * Kits: `statue` (shape `pig`), `stalls` (a row of tables outside a wall run, goods `produce`,
 * `flowers` or `fish`), `globes` (glowing globe lights along a wall run at given heights), `mural`
 * (a painted wall along a line facing a point, palette and style `gum` or `bands`), `crowd`
 * (nothing drawn: people along a line facing a point). A stall row, mural or crowd may name a
 * `crowd`: the people who stand there (src/streetlife.ts), a queue at the counter or browsers in
 * small groups along the row, `out` metres off the wall; a statue's is a queue for a photo with
 * it, `len` metres long from `out` in front of it.
 */
import { readdirSync, readFileSync } from 'node:fs';
import * as THREE from 'three';
import type { CrowdLine } from '../../src/map.ts';
import { StreetProp } from '../../src/streetprops.ts';
import type { FeatureLog } from './fidelity.ts';
import { box } from './landmarks.ts';
import { pointInRing, project, sampleGrid, type MeshData, type OsmData, type OsmWay } from './mapdata.ts';

/** A position: an OSM node (`n<id>`) or [lat, lon]. */
type Point = string | [number, number];

export interface HeroItem {
  id: string;
  kit: 'statue' | 'stalls' | 'globes' | 'mural' | 'crowd';
  /** statue: where it stands; `face` is the point it looks at. */
  at?: Point;
  face?: Point;
  shape?: 'pig';
  /** stalls, globes: the wall run, from one corner node of way `wall` to another, walking its ring. */
  wall?: string;
  from?: string;
  to?: string;
  /** mural: the painted line. */
  line?: Point[];
  goods?: 'produce' | 'flowers' | 'fish';
  /** globes: heights above the street (m); stalls: none. */
  heights?: number[];
  spacing?: number;
  /** mural: bottom and top above the ground (m), and the colours. */
  y0?: number;
  y1?: number;
  palette?: string[];
  style?: 'gum' | 'bands';
  /**
   * stalls, mural, crowd: who stands there, `out` metres off the wall: one behind another at a
   * counter, or in small groups along the row. statue: a queue `len` metres long, `out` in front of it.
   */
  crowd?: { kind: CrowdLine['kind']; out: number; len?: number };
  src: string[];
  notes?: string;
}

export interface HeroZone {
  zone: string;
  about: string;
  sources: Record<string, { title: string; url: string; author?: string; licence?: string; date?: string }>;
  /** Pedestrian lanterns inside this outline ([lat, lon] ring) take the district's globes. */
  historic?: { ring: [number, number][]; src: string[]; notes?: string };
  items: HeroItem[];
}

const HERO_DIR = new URL('../data/hero/', import.meta.url);

/** Every zone file in scripts/data/hero, with each item's sources checked against the file's list. */
export function loadHeroZones(): HeroZone[] {
  const zones: HeroZone[] = [];
  for (const file of readdirSync(HERO_DIR).filter((f) => f.endsWith('.json')).sort()) {
    // Our own records (shape above); a missing source id is a broken citation, so stop the build.
    const zone = JSON.parse(readFileSync(new URL(file, HERO_DIR), 'utf8')) as HeroZone;
    for (const item of zone.items) {
      for (const s of item.src) if (s !== 'osm' && !zone.sources[s]) throw new Error(`hero ${file} ${item.id}: unknown source ${s}`);
      if (!item.src.length) throw new Error(`hero ${file} ${item.id}: no source`);
    }
    zones.push(zone);
  }
  return zones;
}

const c = (hex: string) => new THREE.Color(hex);
const BRONZE = c('#7d5f3e');
const BRONZE_RUBBED = c('#b8945c');
/** Stall kit variants by goods (src/streetprops.ts stall): produce 0-3, fish 4-5, flowers 6-7. */
const STALL_VARIANTS: Record<string, [number, number]> = { produce: [0, 4], fish: [4, 2], flowers: [6, 2] };

export interface HeroBuild {
  names: string[];
  /** Historic district outlines in map metres. */
  historic: [number, number][][];
  /** src/streetprops.ts tuples: the stalls and the globe strings. */
  props: number[];
  /** The lines people stand in at the stalls and walls (src/streetlife.ts). */
  crowds: CrowdLine[];
}

/** Draw every zone's items into `mesh` (the landmarks layer) and `props` (instanced kits: the many small repeated things). */
export function buildHero(zones: HeroZone[], ctx: { osm: OsmData; byId: Map<number, OsmWay>; terrain: Float32Array; mesh: MeshData; features: FeatureLog }): HeroBuild {
  const { osm, byId, terrain, mesh, features } = ctx;
  const names: string[] = [];
  const historic: [number, number][][] = [];
  const props: number[] = [];
  const crowds: CrowdLine[] = [];
  /** A crowd line along a→b, `out` metres toward (ox, oz), its people facing back toward the wall. */
  const crowd = (item: HeroItem, ax: number, az: number, bx: number, bz: number, ox: number, oz: number) => {
    if (!item.crowd || Math.hypot(bx - ax, bz - az) < 1.5) return;
    const o = item.crowd.out;
    crowds.push({ line: [ax + ox * o, az + oz * o, bx + ox * o, bz + oz * o], kind: item.crowd.kind, face: [-ox, -oz] });
  };
  const point = (p: Point): [number, number] => {
    if (Array.isArray(p)) return project(p[1], p[0]);
    const q = osm.nodes.get(Number(p.replace(/^n/, '')));
    if (!q) throw new Error(`hero: no OSM node ${p}`);
    return q;
  };
  const ground = (x: number, z: number) => sampleGrid(terrain, x, z);
  /** A wall run: the corner nodes of `wall` from `from` to `to` along its ring, with the outward normal per edge. */
  const run = (item: HeroItem) => {
    const way = byId.get(Number(item.wall!.replace(/^w/, '')));
    if (!way) throw new Error(`hero ${item.id}: no OSM way ${item.wall}`);
    const ring = way.nodes[0] === way.nodes[way.nodes.length - 1] ? way.nodes.slice(0, -1) : way.nodes;
    const pts = ring.map((n) => osm.nodes.get(n)!);
    const a = ring.indexOf(Number(item.from!.replace(/^n/, '')));
    const b = ring.indexOf(Number(item.to!.replace(/^n/, '')));
    if (a < 0 || b < 0) throw new Error(`hero ${item.id}: ${item.from}/${item.to} not on ${item.wall}`);
    const edges: { ax: number; az: number; bx: number; bz: number; ox: number; oz: number; len: number }[] = [];
    for (let i = a; i !== b; i = (i + 1) % ring.length) {
      const [ax, az] = pts[i], [bx, bz] = pts[(i + 1) % ring.length];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.3) continue;
      let ox = (bz - az) / len, oz = -(bx - ax) / len;
      if (pointInRing((ax + bx) / 2 + ox * 0.5, (az + bz) / 2 + oz * 0.5, pts)) [ox, oz] = [-ox, -oz];
      edges.push({ ax, az, bx, bz, ox, oz, len });
    }
    return edges;
  };
  /** Evenly spaced stations along a wall run, `out` metres off it. */
  const stations = (item: HeroItem, step: number, out: number) => {
    const list: { x: number; z: number; yaw: number; ox: number; oz: number }[] = [];
    for (const e of run(item)) {
      const n = Math.max(1, Math.floor(e.len / step));
      for (let k = 0; k < n; k++) {
        const t = (k + 0.5) / n;
        list.push({ x: e.ax + (e.bx - e.ax) * t + e.ox * out, z: e.az + (e.bz - e.az) * t + e.oz * out, yaw: Math.atan2(e.ox, e.oz), ox: e.ox, oz: e.oz });
      }
    }
    return list;
  };
  const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  /** A box in a local frame (right r, out o) at (x, z) with local offsets. */
  const local = (x: number, z: number, yaw: number) => {
    const rx = Math.cos(yaw), rz = -Math.sin(yaw), ox = Math.sin(yaw), oz = Math.cos(yaw);
    return (u: number, y: number, w: number, size: THREE.Vector3, color: THREE.Color, tilt = 0) => {
      const center = v(x + rx * u + ox * w, y, z + rz * u + oz * w);
      if (!tilt) box(mesh, center, size, yaw, color);
      else {
        const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(tilt, yaw, 0, 'YXZ'));
        mesh.append(new THREE.BoxGeometry(size.x, size.y, size.z), new THREE.Matrix4().compose(center, q, v(1, 1, 1)), color);
      }
    };
  };

  /** The OSM nodes and ways a zone's items name, and how many of them this build's OSM holds. */
  const refs = (zone: HeroZone) => {
    let named = 0;
    let held = 0;
    const node = (p: Point | undefined) => {
      if (typeof p !== 'string') return;
      named++;
      if (osm.nodes.has(Number(p.replace(/^n/, '')))) held++;
    };
    for (const item of zone.items) {
      node(item.at);
      node(item.face);
      for (const p of item.line ?? []) node(p);
      if (item.wall) {
        named++;
        if (byId.has(Number(item.wall.replace(/^w/, '')))) held++;
      }
    }
    return { named, held };
  };

  for (const zone of zones) {
    // A lattice square's build (scripts/lib/cellplan.ts) reads only its own square's OSM: a zone
    // none of whose nodes and ways it holds stands in another piece, and that piece draws it. A
    // zone with some of them missing is a broken record and still throws below.
    const { named, held } = refs(zone);
    if (named > 0 && held === 0) continue;
    if (zone.historic) historic.push(zone.historic.ring.map(([lat, lon]) => project(lon, lat)));
    for (const item of zone.items) {
      const seed = [...item.id].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7);
      let rnd = seed;
      const next = () => ((rnd = (Math.imul(rnd, 1103515245) + 12345) >>> 0) / 4294967296);
      if (item.kit === 'statue') {
        const [x, z] = point(item.at!);
        const [fx, fz] = item.face ? point(item.face) : [x, z + 1];
        const yaw = Math.atan2(fx - x, fz - z);
        const y = ground(x, z);
        const p = local(x, z, yaw);
        // Rachel: a life-size bronze pig on all fours, about 1.2 m long, her snout and back rubbed bright.
        p(0, y + 0.08, 0, v(0.62, 0.16, 1.3), c('#5a5550'));
        p(0, y + 0.62, 0, v(0.58, 0.5, 1.12), BRONZE);
        p(0, y + 0.74, 0.02, v(0.5, 0.36, 1.2), BRONZE);
        p(0, y + 0.66, 0.66, v(0.42, 0.4, 0.34), BRONZE);
        p(0, y + 0.6, 0.88, v(0.22, 0.18, 0.14), BRONZE_RUBBED);
        for (const s of [-1, 1]) p(s * 0.15, y + 0.9, 0.7, v(0.1, 0.16, 0.08), BRONZE, -0.4);
        for (const [lx, lz] of [[-0.18, 0.38], [0.18, 0.38], [-0.18, -0.38], [0.18, -0.38]]) p(lx, y + 0.3, lz, v(0.12, 0.38, 0.12), BRONZE);
        p(0, y + 0.93, -0.05, v(0.34, 0.03, 0.5), BRONZE_RUBBED);
        p(0, y + 0.75, -0.6, v(0.05, 0.05, 0.12), BRONZE);
        if (item.crowd) {
          const len = Math.hypot(fx - x, fz - z) || 1, ux = (fx - x) / len, uz = (fz - z) / len;
          crowd(item, x, z, x + ux * (item.crowd.len ?? 6), z + uz * (item.crowd.len ?? 6), ux, uz);
        }
        features.add('hero', item.id, x, z);
      } else if (item.kit === 'stalls') {
        const [first, variants] = STALL_VARIANTS[item.goods ?? 'produce'] ?? STALL_VARIANTS.produce;
        const list = stations(item, item.spacing ?? 2.1, 0.75);
        for (const s of list) props.push(StreetProp.Stall, s.x, ground(s.x, s.z), s.z, s.yaw, first + Math.floor(next() * variants));
        features.add('hero', `${item.id} (${list.length} stalls)`, list[0]?.x ?? 0, list[0]?.z ?? 0);
        for (const e of run(item)) crowd(item, e.ax, e.az, e.bx, e.bz, e.ox, e.oz);
      } else if (item.kit === 'globes') {
        const list = stations(item, item.spacing ?? 3.2, 0.02);
        for (const s of list) {
          const y = ground(s.x - s.ox * 1.5, s.z - s.oz * 1.5);
          for (const h of item.heights ?? [4]) props.push(StreetProp.Globe, s.x, y + h, s.z, s.yaw, 0);
        }
        features.add('hero', `${item.id} (${list.length * (item.heights ?? [4]).length} globes)`, list[0]?.x ?? 0, list[0]?.z ?? 0);
      } else if (item.kit === 'mural') {
        const pts = item.line!.map(point);
        const [fx, fz] = item.face ? point(item.face) : pts[0];
        const palette = (item.palette ?? ['#d8342c', '#f0cf34', '#2f62b5']).map(c);
        const y0 = item.y0 ?? 0.3, y1 = item.y1 ?? 3;
        mesh.visualOnly(() => {
          for (let i = 1; i < pts.length; i++) {
            const [ax, az] = pts[i - 1], [bx, bz] = pts[i];
            const len = Math.hypot(bx - ax, bz - az);
            if (len < 0.3) continue;
            let ox = (bz - az) / len, oz = -(bx - ax) / len;
            if (ox * (fx - (ax + bx) / 2) + oz * (fz - (az + bz) / 2) < 0) [ox, oz] = [-ox, -oz];
            crowd(item, ax, az, bx, bz, ox, oz);
            const yaw = Math.atan2(ox, oz);
            const cell = item.style === 'gum' ? 0.45 : 1.2;
            const nu = Math.max(1, Math.round(len / cell)), nv = Math.max(1, Math.round((y1 - y0) / cell));
            for (let a = 0; a < nu; a++) {
              const t = (a + 0.5) / nu;
              const x = ax + (bx - ax) * t + ox * 0.06, z = az + (bz - az) * t + oz * 0.06;
              const g = ground(x, z);
              for (let b = 0; b < nv; b++) {
                // Gum is thickest at hand height and thins out above.
                const h = y0 + (b + 0.5) * ((y1 - y0) / nv);
                if (item.style === 'gum' && next() > 1.05 - (h - y0) / (y1 - y0) * 0.6) continue;
                const color = item.style === 'gum' ? palette[Math.floor(next() * palette.length)] : palette[(a + b) % palette.length];
                const s = item.style === 'gum' ? cell * (0.6 + next() * 0.5) : cell;
                // A flat patch on the wall, facing out (counter-clockwise seen from the street).
                const hw = (s * (len / nu / cell)) / 2, hh = s / 2, rx = Math.cos(yaw), rz = -Math.sin(yaw), y = g + h;
                mesh.quad(
                  mesh.vert(x - rx * hw, y - hh, z - rz * hw, color), mesh.vert(x + rx * hw, y - hh, z + rz * hw, color),
                  mesh.vert(x + rx * hw, y + hh, z + rz * hw, color), mesh.vert(x - rx * hw, y + hh, z - rz * hw, color),
                );
              }
            }
          }
        });
        features.add('hero', item.id, pts[0][0], pts[0][1]);
      } else if (item.kit === 'crowd') {
        const pts = item.line!.map(point);
        const [fx, fz] = point(item.face!);
        for (let i = 1; i < pts.length; i++) {
          const [ax, az] = pts[i - 1], [bx, bz] = pts[i];
          const len = Math.hypot(bx - ax, bz - az);
          let ox = (bz - az) / len, oz = -(bx - ax) / len;
          // Off the line away from what they look at, so they face it.
          if (ox * (fx - (ax + bx) / 2) + oz * (fz - (az + bz) / 2) > 0) [ox, oz] = [-ox, -oz];
          crowd(item, ax, az, bx, bz, ox, oz);
        }
        features.add('hero', item.id, pts[0][0], pts[0][1]);
      }
      names.push(`${zone.zone}: ${item.id}`);
    }
  }
  return { names, historic, props, crowds };
}
