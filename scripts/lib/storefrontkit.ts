/**
 * The storefront kit: parametric shopfront parts drawn from a business's look record (the zone
 * files in scripts/data/storefronts/) onto its frontage (storefronts.ts), into the building layer,
 * so they stream and batch per tile with the buildings and cost no draw call of their own.
 *
 * Parts: a ground-floor surround in the shop's paint, shop glazing with its frame, transom and
 * door (Facade.ShopGlass, drawn by the facade shader, lit from inside at night), a bulkhead, signs
 * (painted fascia board with gooseneck lamps, lightbox cabinet with its rim, channel letters with
 * their returns and raceway, lettering painted on the wall, neon on the wall or in the window,
 * window vinyl, projecting blade on its bracket), awnings (fixed or retractable, plain or striped,
 * valance lettering), and extras (string lights and neon tubes as Facade.Neon, mural bands). A
 * business whose record carries no signs gets a sign derived from its category and branding
 * (signlook.ts), varied so neighbours never share a template.
 *
 * Lettering is glyph runs over the constant SDF glyph atlas (glyphatlas.ts): each line rides in its
 * tile as a baseline, a size, colours and a glyph index and advance per letter, and the runtime
 * (src/lettering.ts) makes the quads. Traced signs (`art`, storefrontart.ts) are fields rendered
 * here, one per colour, packed per stream tile into the tile's art page (pageArt); neon art tubes
 * are geometry. Both are Facade.Lettering: cut out of their quad by the field, so they sit on any
 * board, wall or glass; sign boards' own faces are Facade.Lettering too, so they light with them.
 */
import * as THREE from 'three';
import { readdirSync, readFileSync } from 'node:fs';
import { Facade, passageLintel, type StreetRun } from './city.ts';
import { ADVANCE_UNITS, foldText, LETTER_STYLES, packFields, type GlyphAtlas, type LetterStyle } from './glyphatlas.ts';
import { MeshData, sampleGrid } from './mapdata.ts';
import { artLayers, artSize, parsePath, type ArtLayer, type ArtPiece } from './storefrontart.ts';
import { deriveLook, templateOf, type Look, type LookInput } from './signlook.ts';
import type { FacadeGround } from './facades.ts';
import type { Frontage, FrontageOverride, ZoneBlock, ZoneBox } from './storefronts.ts';

// ---------- the record ----------
export type SignKind = 'fascia' | 'box' | 'channel' | 'window' | 'blade' | 'marquee' | 'wall' | 'neon';
const SIGN_KINDS: SignKind[] = ['fascia', 'box', 'channel', 'window', 'blade', 'marquee', 'wall', 'neon'];

/** Every observed field names its source (a `sources` id of its zone) and the date the source shows. */
export interface Sourced { src: string; date: string }
export interface LetterLine {
  text: string; style: LetterStyle; colour: string; /** Letter (cap) height, m. */ size?: number; /** Ink glows at night (neon tubes). */ neon?: boolean;
  /** Letter spacing added after each letter, em (a tracked-out capital sign). */
  tracking?: number;
}
export interface SignRecord extends Sourced {
  kind: SignKind;
  /** Lettering in a type class; may be left out when `art` carries the sign. */
  lines?: LetterLine[];
  /** Board or wall colour behind the lettering. */
  board?: string;
  /**
   * Lit from inside: the whole face glows after dark (lightboxes, marquees, lit channel faces);
   * `bright` where the night photo shows it outshining the shop windows (a strong lightbox, a sign
   * read from blocks away).
   */
  lit?: boolean | 'bright';
  /** Centre along the tenant's share, 0 = its left end seen from the street; default the middle. */
  at?: number;
  /** Board width along the wall (blade: out from the wall) and height, m; default the kind's real size (SIGN_SIZES). */
  width?: number;
  height?: number;
  /** Bottom edge above the sidewalk, m. */
  y?: number;
  /**
   * How `width`, `height`, `y` and the lines' sizes were measured: `photo` (scaled off the photo `src`
   * against the storefront in it: its door, 2.1 m, or its glass head), `site` (the business's own
   * dimensions). Unmeasured sizes are the record's reading of the photo, or the kind's real size.
   */
  sized?: 'photo' | 'site';
  /** Neon tube outline round the board. */
  tube?: string;
  /** Channel letters: how far the letters stand off the wall (their returns), m; default 0.08. */
  depth?: number;
  /** Channel letters: the raceway box they are mounted on, its colour. */
  raceway?: string;
  /** Lightbox: the cabinet's rim colour. */
  frame?: string;
  /** Gooseneck lamps over a painted board, the colour they glow after dark. */
  lamps?: string;
  /** `window`: neon hung inside the shop window rather than on the wall over it. `awning`: any kind, lettered on the awning's front (valance or canopy fascia). */
  mount?: 'window' | 'awning';
  /** What the sign was read from: the street photo, or (sign unreadable or blocked) the business's own branding. */
  basis?: 'photo' | 'brand';
  /** The sign itself, traced: vector pieces in metres on its face, y down from the face's top-left (storefrontart.ts). */
  art?: ArtPiece[];
  /** Where the art came from: the business's own vector logo ('logo') or a trace of a photo ('photo'). */
  artSource?: 'logo' | 'photo';
  /** The photo crop the art is checked against (`pnpm storefronts --sheet`): a source with an `image`, and the sign face's corners in it, px, top-left, top-right, bottom-right, bottom-left. */
  artFrom?: { src: string; corners: [number, number][] };
}
export interface AwningRecord extends Sourced {
  /** `canopy`: a flat projecting canopy with a tall fascia (a corner bank's, a college bookstore's). */
  type: 'none' | 'fixed' | 'retractable' | 'canopy';
  colour?: string;
  stripe?: string;
  valance?: LetterLine;
  /** Span along the share, fractions from its left end. */
  from?: number;
  to?: number;
  /** How far it reaches out from the wall, m; default by type (AWNING_SHAPES). */
  depth?: number;
  /** Its valance's (a canopy's fascia's) height, m; at least as tall as the lettering on it. */
  height?: number;
  /** Bottom of the valance above the sidewalk, m. */
  y?: number;
  /** A deep canopy's columns, from its front edge down to the sidewalk every `spacing` m (a market arcade's). */
  posts?: { spacing: number; colour?: string };
  /** Lamps along a canopy's front under its fascia, and its underside lit after dark. */
  lights?: boolean;
  /** Planter boxes in this colour along a canopy's top, with greenery and flowers in them (the Market's roof gardens). */
  planters?: string;
}
export interface ShopfrontRecord extends Sourced {
  /** Glass share of the frontage width, 0..1. */
  glazing: number;
  /** Door centre along the glazing, 0 = left end seen from the street. */
  door: number;
  /** Top of the shop glass above the sidewalk, m. */
  head?: number;
  bulkhead?: { material: string; colour: string; height: number };
  frame: string;
  /** Ground-floor paint round the glass, up through the sign band. */
  surround?: string;
}
/** The facade above (and around) the shopfront; `host` when it is the whole building's (a market hall's anchor). */
export interface UpperRecord extends Sourced { material: string; colour: string; host?: boolean }
export interface ExtraRecord extends Sourced {
  kind: 'mural' | 'neon_tubes' | 'string_lights' | 'seating' | 'patio' | 'lamps';
  colours?: string[];
  from?: number;
  to?: number;
  note?: string;
}
export interface StorefrontRecord {
  name: string;
  /** Date this record was last checked against its sources. */
  checked: string;
  match?: FrontageOverride;
  signs?: SignRecord[];
  awning?: AwningRecord;
  storefront?: ShopfrontRecord;
  upper?: UpperRecord;
  extras?: ExtraRecord[];
  /** Fields a vision pass over street-level imagery would fill or re-check for this business. */
  vision?: string[];
  notes?: string;
}
export interface SourceRecord {
  title: string; url: string; author?: string; licence: string; date: string;
  /** Direct image URL (tracing and review crops). */
  image?: string;
  /** A Mapillary image id: the review sheet looks up its current 2048 px image (Mapillary's image URLs expire). */
  mapillary?: string;
}

/** One zone file: scripts/data/storefronts/<zone>.json. */
export interface ZoneFile {
  zone: string;
  about?: string;
  /** Lon/lat boxes whose named businesses get frontages; zones never overlap. */
  boxes: ZoneBox[];
  /** Named address ranges the report breaks the match rate down by. */
  blocks?: ZoneBlock[];
  sources: Record<string, SourceRecord>;
  records: Record<string, StorefrontRecord>;
}
export interface Zone extends ZoneFile { file: string }
export interface Looks { zones: Zone[]; /** Every zone's records by OSM key. */ records: Record<string, StorefrontRecord>; problems: string[] }

const ZONE_DIR = new URL('../data/storefronts/', import.meta.url);
const HEX = /^#[0-9a-f]{6}$/i;

/** Every zone file and its records, with every problem (bad colour, unknown source, bad path) listed, not thrown. */
export function loadZones(): Looks {
  const zones: Zone[] = readdirSync(ZONE_DIR).filter((f) => f.endsWith('.json')).sort()
    .map((file) => ({ ...(JSON.parse(readFileSync(new URL(file, ZONE_DIR), 'utf8')) as ZoneFile), file }));
  const problems: string[] = [];
  const records: Record<string, StorefrontRecord> = {};
  for (const z of zones) {
    if (!z.zone || !z.boxes?.length) problems.push(`${z.file}: needs a zone name and at least one box`);
    for (const b of z.boxes ?? []) {
      if (!(b.south < b.north && b.west < b.east)) problems.push(`${z.file}: box ${JSON.stringify(b)} is not south < north, west < east`);
      for (const other of zones) {
        if (other === z) continue;
        for (const o of other.boxes ?? []) {
          if (b.south < o.north && o.south < b.north && b.west < o.east && o.west < b.east && z.file < other.file) problems.push(`${z.file}: a box overlaps ${other.file}'s`);
        }
      }
    }
    for (const [key, r] of Object.entries(z.records ?? {})) {
      const where = `${z.file} ${key} (${r.name})`;
      if (records[key]) problems.push(`${where}: also recorded in another zone`);
      records[key] = r;
      const sourced = (field: string, s: Sourced) => {
        if (!z.sources[s.src]) problems.push(`${where}: ${field} cites unknown source ${s.src}`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(s.date)) problems.push(`${where}: ${field} has no date`);
      };
      const colour = (field: string, c: string | undefined) => {
        if (c !== undefined && !HEX.test(c)) problems.push(`${where}: ${field} colour ${c} is not #rrggbb`);
      };
      const line = (field: string, l: LetterLine) => {
        if (!LETTER_STYLES.includes(l.style)) problems.push(`${where}: ${field} style ${l.style}`);
        if (!foldText(l.text).trim()) problems.push(`${where}: ${field} text ${JSON.stringify(l.text)} has no letters the glyph atlas carries`);
        colour(field, l.colour);
      };
      r.signs?.forEach((s, i) => {
        sourced(`sign ${i}`, s);
        if (!SIGN_KINDS.includes(s.kind)) problems.push(`${where}: sign ${i} kind ${s.kind}`);
        // A plain board (a shop's coloured band under its lettering) needs its own size and colour.
        const plain = (s.kind === 'fascia' || s.kind === 'box') && s.board && s.width && s.height;
        if (!s.lines?.length && !s.art?.length && !plain) problems.push(`${where}: sign ${i} has neither lines nor art (nor a board's colour and size)`);
        if (s.sized !== undefined && s.sized !== 'photo' && s.sized !== 'site') problems.push(`${where}: sign ${i} sized ${s.sized}`);
        if (s.mount !== undefined && s.mount !== 'window' && s.mount !== 'awning') problems.push(`${where}: sign ${i} mount ${s.mount}`);
        if (s.mount === 'awning' && (!r.awning || r.awning.type === 'none')) problems.push(`${where}: sign ${i} is lettered on an awning the record does not have`);
        if (s.lit !== undefined && typeof s.lit !== 'boolean' && s.lit !== 'bright') problems.push(`${where}: sign ${i} lit ${s.lit}`);
        colour(`sign ${i} board`, s.board);
        colour(`sign ${i} tube`, s.tube);
        colour(`sign ${i} raceway`, s.raceway);
        colour(`sign ${i} frame`, s.frame);
        colour(`sign ${i} lamps`, s.lamps);
        if (s.basis !== undefined && s.basis !== 'photo' && s.basis !== 'brand') problems.push(`${where}: sign ${i} basis ${s.basis}`);
        s.lines?.forEach((l) => line(`sign ${i}`, l));
        if (s.art?.length) {
          if (s.artSource !== 'logo' && s.artSource !== 'photo') problems.push(`${where}: sign ${i} art needs artSource 'logo' or 'photo'`);
          s.art.forEach((p, k) => {
            colour(`sign ${i} art ${k}`, p.colour);
            if (p.kind !== 'fill' && p.kind !== 'tube') problems.push(`${where}: sign ${i} art ${k} kind ${p.kind}`);
            try {
              if (!parsePath(p.d).length) problems.push(`${where}: sign ${i} art ${k} has an empty path`);
            } catch (error) {
              problems.push(`${where}: sign ${i} art ${k}: ${(error as Error).message}`);
            }
          });
        }
        if (s.artFrom && !z.sources[s.artFrom.src]?.image && !z.sources[s.artFrom.src]?.mapillary) problems.push(`${where}: sign ${i} artFrom cites ${s.artFrom.src}, which has no image`);
      });
      if (r.awning) {
        sourced('awning', r.awning);
        colour('awning', r.awning.colour);
        colour('awning stripe', r.awning.stripe);
        if (r.awning.valance) line('valance', r.awning.valance);
        if (!(r.awning.type in AWNING_SHAPES) && r.awning.type !== 'none') problems.push(`${where}: awning type ${r.awning.type}`);
      }
      if (r.storefront) {
        sourced('storefront', r.storefront);
        colour('frame', r.storefront.frame);
        colour('surround', r.storefront.surround);
        colour('bulkhead', r.storefront.bulkhead?.colour);
      }
      if (r.upper) { sourced('upper', r.upper); colour('upper', r.upper.colour); }
      r.extras?.forEach((e, i) => { sourced(`extra ${i}`, e); e.colours?.forEach((c) => colour(`extra ${i}`, c)); });
    }
  }
  return { zones, records, problems };
}

/** What a record changes about matching, for matchFrontages. */
export const matchOverrides = (records: Record<string, StorefrontRecord>): Record<string, FrontageOverride> =>
  Object.fromEntries(Object.entries(records).filter(([, r]) => r.match).map(([key, r]) => [key, r.match!]));

/** The in-game credit for the photographs the records were read from (share-alike licences ask for it). */
export function lookCredit(zones: Zone[]): string {
  const byLicence = new Map<string, Set<string>>();
  for (const s of zones.flatMap((z) => Object.values(z.sources))) {
    if (!s.author) continue;
    const list = byLicence.get(s.licence) ?? new Set<string>();
    list.add(s.author);
    byLicence.set(s.licence, list);
  }
  return [...byLicence].map(([licence, authors]) => ` · Storefront looks: photos by ${[...authors].join(', ')} (${licence})`).join('');
}

/**
 * The name as a sign would carry it: no branch suffix ("Via Tribunali - Capitol Hill"), accents
 * folded where the glyph atlas lacks them ("Sadō" to "Sado").
 */
export const signName = (name: string) => foldText(name.replace(/\s+[-–]\s+.*$/, '')).trim();

const colourOf = (hex: string) => new THREE.Color(hex);

/** A host's roof height, whether it is skipped (it bridges a street), and the streets passing under it. */
export interface HostInfo { top: number; skip: boolean; passage?: StreetRun[] }

/**
 * Building wall colours from look records: a record's `upper` colours its host when the business
 * fronts most of the host's wall run (or the record says the colour is the whole building's).
 */
export function wallColoursOf(frontages: Frontage[], records: Record<string, StorefrontRecord>): Map<number, string> {
  const out = new Map<number, string>();
  for (const f of frontages) {
    const upper = records[f.business.key]?.upper;
    if (upper && (upper.host || (!f.secondary && (f.t1 - f.t0) / f.run.length >= 0.7))) out.set(f.run.host, upper.colour);
  }
  return out;
}

// ---------- lettering runs and art pages ----------
/** Lettering flags, in Facade.Lettering's high bits (the facade shader's kind-13 branch). */
const NEON_INK = 1;
/** Lit from behind: a lightbox face and its letters. */
const LIT_FACE = 2;
/** A sign board's own face: solid in its vertex colour, lamp-lit after dark. */
const BOARD_FACE = 4;
/** Traced art: the field comes from the tile's art page, not the glyph atlas. */
const ART = 8;
/** A lit face that glows brighter after dark (`lit: 'bright'`); bit 7 of a packed run's kind byte. */
const BRIGHT = 16;

/** One line of lettering as it rides in its tile (src/lettering.ts makes the quads). */
export interface LetterRun {
  /** Baseline start, world. */
  x: number;
  y: number;
  z: number;
  /** Facing, unit and level. */
  fx: number;
  fz: number;
  /** Em size, m. */
  em: number;
  ink: string;
  flags: number;
  style: LetterStyle;
  glyphs: number[];
  advances: number[];
  /** The run's middle, for the tile it rides in. */
  cx: number;
  cz: number;
}

/** A tile's runs as the stream tile stores them (src/lettering.ts reads the same layout). */
export interface PackedRuns {
  /** Baseline start x, y, z per line. */
  origin: Float32Array;
  /** Per line: facing as a turn (0..65535 from +z towards +x), em size in mm, glyph count. */
  line: Uint16Array;
  /** Per line: ink sRGB. */
  ink: Uint8Array;
  /** Per line: flags (low four bits) | style index << 4 | 128 for a bright lit face. */
  kind: Uint8Array;
  /** Per glyph: atlas character index, advance in 1/ADVANCE_UNITS em. */
  glyph: Uint8Array;
}

export function packRuns(runs: LetterRun[]): PackedRuns {
  const glyphs = runs.reduce((n, r) => n + r.glyphs.length, 0);
  const out: PackedRuns = {
    origin: new Float32Array(runs.length * 3),
    line: new Uint16Array(runs.length * 3),
    ink: new Uint8Array(runs.length * 3),
    kind: new Uint8Array(runs.length),
    glyph: new Uint8Array(glyphs * 2),
  };
  let g = 0;
  runs.forEach((r, i) => {
    out.origin.set([r.x, r.y, r.z], i * 3);
    const turn = Math.atan2(r.fx, r.fz) / (2 * Math.PI);
    // The em rides as whole millimetres in a Uint16: anything outside (0, 65.535] m would wrap.
    if (!(r.em > 0 && r.em < 65.5)) throw new Error(`lettering: an em of ${r.em} m in ${r.style} does not fit the tile's em field`);
    out.line.set([Math.round((turn - Math.floor(turn)) * 65536) & 65535, Math.round(r.em * 1000), r.glyphs.length], i * 3);
    const ink = parseInt(r.ink.slice(1), 16);
    out.ink.set([(ink >> 16) & 255, (ink >> 8) & 255, ink & 255], i * 3);
    out.kind[i] = (r.flags & 15) | (LETTER_STYLES.indexOf(r.style) << 4) | (r.flags & BRIGHT ? 128 : 0);
    r.glyphs.forEach((c, k) => {
      if (r.advances[k] > 255) throw new Error(`lettering: an advance of ${r.advances[k]} in ${r.style} overflows a byte`);
      out.glyph[g++] = c;
      out.glyph[g++] = r.advances[k];
    });
  });
  return out;
}

/** One stream tile's art page: the fields its traced signs use, packed in rows. */
export interface ArtPage { width: number; height: number; layers: number; bytes: Uint8Array }

/**
 * Pack each tile's art fields into its own page and point the art quads at it. `tileOf` is the
 * map build's tile rule (a triangle goes to the tile holding its centroid). A quad whose two
 * triangles fall in two tiles gets its own vertices in each: a vertex carries one page's texels.
 */
export function pageArt(mesh: MeshData, layers: ArtLayer[], artVerts: Map<number, number>, tileOf: (x: number, z: number) => string): Map<string, ArtPage> {
  const { pos, attr, idx } = mesh;
  const tiles = new Map<string, Map<number, number>>();
  const owner = new Map<number, string>();
  const copies = new Map<string, number>();
  const triangles = idx.length;
  for (let t = 0; t < triangles; t += 3) {
    const layer = artVerts.get(idx[t]);
    if (layer === undefined) continue;
    const [a, b, c] = [idx[t], idx[t + 1], idx[t + 2]];
    const key = tileOf((pos[a * 3] + pos[b * 3] + pos[c * 3]) / 3, (pos[a * 3 + 2] + pos[b * 3 + 2] + pos[c * 3 + 2]) / 3);
    let verts = tiles.get(key);
    if (!verts) tiles.set(key, (verts = new Map()));
    for (let k = 0; k < 3; k++) {
      let v = idx[t + k];
      const held = owner.get(v);
      if (held === undefined) owner.set(v, key);
      else if (held !== key) {
        const copyKey = `${v}|${key}`;
        v = copies.get(copyKey) ?? mesh.copyVert(v);
        copies.set(copyKey, v);
        owner.set(v, key);
        idx[t + k] = v;
      }
      verts.set(v, layer);
    }
  }
  const pages = new Map<string, ArtPage>();
  for (const [key, verts] of tiles) {
    const used = [...new Set(verts.values())];
    const fields = used.map((l) => ({ w: layers[l].fw, h: layers[l].fh }));
    // The narrowest power-of-two width that keeps the page no taller than wide (4096 at most).
    let width = 256;
    while (width < Math.max(...fields.map((f) => f.w)) + 1) width *= 2;
    let packed = packFields(fields, width);
    while (packed.height > width && width < 4096) packed = packFields(fields, (width *= 2));
    if (packed.height > 4096) throw new Error(`storefront art: tile ${key} needs a ${width}x${packed.height} page`);
    const bytes = new Uint8Array(width * packed.height);
    const at = new Map<number, [number, number]>();
    used.forEach((l, i) => {
      const [px, py] = packed.place[i];
      const { field, fw, fh } = layers[l];
      for (let y = 0; y < fh; y++) bytes.set(field.subarray(y * fw, (y + 1) * fw), (py + y) * width + px);
      at.set(l, [px, py]);
    });
    for (const [v, l] of verts) {
      const [px, py] = at.get(l)!;
      attr[v * 4] += px;
      attr[v * 4 + 1] += py;
    }
    pages.set(key, { width, height: packed.height, layers: used.length, bytes });
  }
  return pages;
}

// ---------- the parts ----------
const FALLBACK_BOARD = '#1e2427';
const FALLBACK_INK = '#f2eee2';
const DEFAULT_HEAD = 3.3;
const WALL_LIFT = 0.04;
/** The main line of a street-facing sign is at least this tall (cap height, m), width permitting, so it reads from across the street. */
const MIN_CAP = 0.26;
const MIN_BLADE_CAP = 0.2;
/** Smallest cap height (m) a line is drawn at: lines that fit their sign only smaller (a sliver of frontage) are left off. */
const MIN_LEGIBLE_CAP = 0.06;
const TUBE_WIDTH = 0.025;

/**
 * A sign's real size by kind, for what its record does not measure (m): `cap`, its main line's cap
 * height; `height`, a board's least height; `reach`, how far a blade stands out from the wall; `lift`,
 * its bottom over the shop glass. Caps, board heights and the blade's reach: medians of the pilot's
 * signs measured off their photos (`sized: 'photo'` in pike-pine.json: 6 fascia boards, 3 lightboxes,
 * 10 channel signs, 5 blades). The pilot measured no wall, neon, window or marquee sign, nor where
 * signs sit over the glass: those are the kit's earlier sizes.
 */
export const SIGN_SIZES: Record<SignKind, { cap: number; height?: number; reach?: number; lift: number }> = {
  fascia: { cap: 0.43, height: 0.8, lift: 0.12 },
  box: { cap: 0.34, height: 0.65, lift: 0.12 },
  channel: { cap: 0.4, lift: 0.12 },
  wall: { cap: 0.34, lift: 0.12 },
  neon: { cap: 0.34, lift: 0.12 },
  window: { cap: 0.18, lift: 0 },
  blade: { cap: 0.2, height: 1.1, reach: 1.2, lift: 0.2 },
  marquee: { cap: 0.34, lift: 0.12 },
};

/** An awning's shape by type (m): how far it reaches out, how far its slope drops, its valance's height. */
const AWNING_SHAPES: Record<Exclude<AwningRecord['type'], 'none'>, { depth: number; drop: number; valance: number }> = {
  fixed: { depth: 1.4, drop: 0.6, valance: 0.4 },
  retractable: { depth: 1.4, drop: 0.45, valance: 0.28 },
  canopy: { depth: 2.2, drop: 0, valance: 0.5 },
};
/** Lowest an awning's valance hangs over the sidewalk, m (a walker's head room with a margin). */
const AWNING_CLEARANCE = 2.6;
/** A wall sign over an awning is seen over its front edge from this far out (m: across a two-lane street) at eye height (m). */
const SIGHT = 15;
const EYE_HEIGHT = 1.6;
/** An upstairs or basement tenant's plaque by its door: its bottom over the sidewalk (m). */
const PLAQUE_Y = 2.3;
/** Lettering on the glass under an awning is read from this far out (m: the sidewalk's far side). */
const NEAR = 8;

/** A local frame on one frontage: along-wall right `d`, outward `n`, sidewalk `g`; the share t0..t1 of a wall run `len` long. */
interface Frame { ax: number; az: number; dx: number; dz: number; nx: number; nz: number; g: number; t0: number; t1: number; len?: number }

/** A sign board's faces: its front, or a blade's two ends, and the flags their lettering carries. */
interface SignFace { flags: number; ends: boolean }

/** Where a sign face's art goes: its top-left corner (world), and right and facing (level unit vectors). */
export interface ArtPlace { x: number; y: number; z: number; rx: number; rz: number; fx: number; fz: number }

/** Traced art a hand-built landmark carries (starbucks.ts): its pieces on a face whose top-left corner is `at`; `lit` glows after dark. */
export interface LandmarkArt { pieces: ArtPiece[]; at: ArtPlace; lit: boolean }

/**
 * A recorded sign as the map build drew it, or why it was not drawn: world:check's signs section
 * reads them (storefront-signs.json) to confirm every one shows from its street.
 */
export interface PlacedSign {
  key: string;
  name: string;
  /** Its index in the record's signs; -1: the record's awning valance. */
  sign: number;
  kind: string;
  text: string;
  /** The wall under it (its middle along the wall) and the wall's outward normal, toward the street. */
  x: number;
  z: number;
  nx: number;
  nz: number;
  /** Not drawn: why. */
  why?: string;
  /**
   * Drawn: its face's centre, right and facing (level unit vectors), width and height (m). A blade's
   * board (`both`) is lettered on both faces, each `half` in front of the centre.
   */
  face?: { x: number; y: number; z: number; rx: number; rz: number; fx: number; fz: number; w: number; h: number; half?: number; both?: boolean };
}
type SignRef = Omit<PlacedSign, 'why' | 'face'>;

class Kit {
  quads = 0;
  readonly runs: LetterRun[] = [];
  readonly layers: ArtLayer[] = [];
  /** Art quads' vertices and the layer each samples. */
  readonly artVerts = new Map<number, number>();
  private readonly layersOf = new Map<ArtPiece[], number[]>();

  constructor(readonly mesh: MeshData, private readonly glyphs: GlyphAtlas) {}
  /** Recorded signs as drawn (or not), and the one being drawn now (null: a derived sign, not reported). */
  readonly placed: PlacedSign[] = [];
  current: SignRef | null = null;

  private p(f: Frame, t: number, out: number, y: number): [number, number, number] {
    return [f.ax + f.dx * t + f.nx * out, y, f.az + f.dz * t + f.nz * out];
  }

  /** Signs drawn on the walls (their wall line, t along it, heights), by 16 m cell, so a plaque keeps clear of them. */
  private readonly claimed = new Map<string, { ax: number; az: number; dx: number; dz: number; t0: number; t1: number; y0: number; y1: number }[]>();

  claim(f: Frame, t0: number, t1: number, y0: number, y1: number) {
    const t = (t0 + t1) / 2;
    const key = `${Math.floor((f.ax + f.dx * t) / 16)},${Math.floor((f.az + f.dz * t) / 16)}`;
    const list = this.claimed.get(key) ?? [];
    list.push({ ax: f.ax, az: f.az, dx: f.dx, dz: f.dz, t0, t1, y0, y1 });
    this.claimed.set(key, list);
  }

  /** Whether a sign already drawn on this wall line (any wall run along it) overlaps the rectangle, with a 5 cm margin. */
  covered(f: Frame, t0: number, t1: number, y0: number, y1: number) {
    const t = (t0 + t1) / 2;
    const cx = Math.floor((f.ax + f.dx * t) / 16), cz = Math.floor((f.az + f.dz * t) / 16);
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      for (const c of this.claimed.get(`${cx + dx},${cz + dz}`) ?? []) {
        const dot = c.dx * f.dx + c.dz * f.dz;
        if (Math.abs(dot) < 0.99 || Math.abs((c.ax - f.ax) * f.dz - (c.az - f.az) * f.dx) > 0.5) continue;
        const along = (c.ax - f.ax) * f.dx + (c.az - f.az) * f.dz;
        const a = along + c.t0 * dot, b = along + c.t1 * dot;
        if (Math.min(a, b) < t1 + 0.05 && Math.max(a, b) > t0 - 0.05 && c.y0 < y1 + 0.05 && c.y1 > y0 - 0.05) return true;
      }
    }
    return false;
  }

  /** A recorded sign of `fr` about to be drawn at `t` along its frame. */
  signRef(fr: Frontage, f: Frame, sign: number, kind: string, lines: LetterLine[] | undefined, t: number): SignRef {
    return { key: fr.business.key, name: fr.business.name, sign, kind, text: lines?.map((l) => l.text).join(' / ') || 'art', x: f.ax + f.dx * t, z: f.az + f.dz * t, nx: f.nx, nz: f.nz };
  }

  /** The current recorded sign was drawn with this face. */
  placeSign(face: NonNullable<PlacedSign['face']>) {
    if (this.current) this.placed.push({ ...this.current, face });
    this.current = null;
  }

  /** The current recorded sign (or `ref`) was not drawn. */
  missSign(why: string, ref = this.current) {
    if (ref) this.placed.push({ ...ref, why });
    this.current = null;
  }

  /** A flat quad parallel to the wall, `out` m in front of it. */
  panel(f: Frame, t0: number, t1: number, y0: number, y1: number, out: number, colour: THREE.Color, kind: number, u0 = 0, u1 = 0, v0 = 0, v1 = 0, seed = 0) {
    const m = this.mesh;
    const [ax, , az] = this.p(f, t0, out, 0);
    const [bx, , bz] = this.p(f, t1, out, 0);
    m.quad(
      m.vert(ax, y0, az, colour, u0, v0, seed, kind), m.vert(bx, y0, bz, colour, u1, v0, seed, kind),
      m.vert(bx, y1, bz, colour, u1, v1, seed, kind), m.vert(ax, y1, az, colour, u0, v1, seed, kind),
    );
    this.quads++;
  }

  /**
   * An axis-aligned (to the frontage) box: along t0..t1, up y0..y1, out o0..o1; no back face. A
   * sign board's faces (`sign`) are Facade.Lettering board faces, so they light with their letters.
   */
  box(f: Frame, t0: number, t1: number, y0: number, y1: number, o0: number, o1: number, colour: THREE.Color, kind = Facade.Plain + 16, sign?: SignFace) {
    const m = this.mesh;
    const vert = (k: number) => (t: number, y: number, o: number) => { const [x, , z] = this.p(f, t, o, 0); return m.vert(x, y, z, colour, 0, 0, 0, k); };
    const plain = vert(kind);
    const faced = sign ? vert(Facade.Lettering + 16 * (sign.flags | BOARD_FACE)) : plain;
    const front = sign && !sign.ends ? faced : plain;
    const end = sign?.ends ? faced : plain;
    m.quad(front(t0, y0, o1), front(t1, y0, o1), front(t1, y1, o1), front(t0, y1, o1));
    m.quad(plain(t0, y1, o0), plain(t0, y1, o1), plain(t1, y1, o1), plain(t1, y1, o0)); // top
    m.quad(plain(t0, y0, o0), plain(t1, y0, o0), plain(t1, y0, o1), plain(t0, y0, o1)); // bottom
    m.quad(end(t0, y0, o0), end(t0, y0, o1), end(t0, y1, o1), end(t0, y1, o0)); // left
    m.quad(end(t1, y0, o1), end(t1, y0, o0), end(t1, y1, o0), end(t1, y1, o1)); // right
    this.quads += 5;
  }

  /**
   * A strut in the plane square to the wall at `t`: from (o0, y0) to (o1, y1) (out from the wall,
   * up), `w` m square in section. Blade brackets' arms and braces, gooseneck lamp arms.
   */
  bar(f: Frame, t: number, o0: number, y0: number, o1: number, y1: number, w: number, colour: THREE.Color, kind = Facade.Plain + 16) {
    const m = this.mesh;
    const len = Math.hypot(o1 - o0, y1 - y0) || 1;
    // Across the strut in its plane (perpendicular to it), and along the wall.
    const ao = (-(y1 - y0) / len) * (w / 2);
    const ay = ((o1 - o0) / len) * (w / 2);
    const v = (dt: number, o: number, y: number) => { const [x, , z] = this.p(f, t + dt, o, 0); return m.vert(x, y, z, colour, 0, 0, 0, kind); };
    const h = w / 2;
    const ring = (o: number, y: number) => [v(-h, o - ao, y - ay), v(h, o - ao, y - ay), v(h, o + ao, y + ay), v(-h, o + ao, y + ay)];
    const a = ring(o0, y0);
    const b = ring(o1, y1);
    for (let k = 0; k < 4; k++) m.quad(a[k], b[k], b[(k + 1) % 4], a[(k + 1) % 4]);
    this.quads += 4;
  }

  /** A line laid out: glyphs, advances (1/ADVANCE_UNITS em, tracking added) and width in em. */
  private layout(l: { style: LetterStyle; text: string; tracking?: number }) {
    const run = this.glyphs.layout(l.style, l.text);
    if (!l.tracking) return run;
    const extra = Math.round(l.tracking * ADVANCE_UNITS);
    const advances = run.advances.map((a, i) => (i + 1 < run.advances.length ? a + extra : a));
    return { ...run, advances, width: advances.reduce((s, a) => s + a, 0) / ADVANCE_UNITS };
  }

  /** Width (m) a line takes at cap height `size`. */
  lineWidth(l: { style: LetterStyle; text: string; tracking?: number }, size: number): number {
    return this.layout(l).width * (size / this.glyphs.cap(l.style));
  }

  /** One lettered line centred at (cx, cy, cz), facing (fx, fz): a run of glyphs for its tile. */
  line(l: LetterLine, size: number, cx: number, cy: number, cz: number, fx: number, fz: number, flags: number) {
    const run = this.layout(l);
    const em = size / this.glyphs.cap(l.style);
    const half = (run.width * em) / 2;
    // Text runs to the right as seen by someone facing it: right = (fz, -fx).
    this.runs.push({
      x: cx - fz * half, y: cy - size / 2, z: cz + fx * half, fx, fz, em, ink: l.colour, flags: flags | (l.neon ? NEON_INK : 0),
      style: l.style, glyphs: run.glyphs, advances: run.advances, cx, cz,
    });
  }

  /** A sign's traced art on one face: a quad per colour field, and the neon tubes as geometry. */
  art(pieces: ArtPiece[], at: ArtPlace, flags: number) {
    let ids = this.layersOf.get(pieces);
    if (!ids) {
      ids = artLayers(pieces).map((l) => this.layers.push(l) - 1);
      this.layersOf.set(pieces, ids);
    }
    const m = this.mesh;
    ids.forEach((id, i) => {
      const l = this.layers[id];
      const out = 0.012 + 0.004 * i;
      const ink = colourOf(l.colour);
      const kind = Facade.Lettering + 16 * (flags | ART);
      const vert = (sx: number, sy: number, u: number, v: number) => {
        const v0 = m.vert(at.x + at.rx * sx + at.fx * out, at.y - sy, at.z + at.rz * sx + at.fz * out, ink, u, v, 0, kind);
        this.artVerts.set(v0, id);
        return v0;
      };
      m.quad(vert(l.x, l.y + l.h, 0, l.fh), vert(l.x + l.w, l.y + l.h, l.fw, l.fh), vert(l.x + l.w, l.y, l.fw, 0), vert(l.x, l.y, 0, 0));
      this.quads++;
    });
    for (const p of pieces) {
      if (p.kind !== 'tube') continue;
      const r = (p.width ?? TUBE_WIDTH) / 2;
      const out = 0.015 + r;
      for (const poly of parsePath(p.d)) {
        const pts = poly.pts.map(([sx, sy]): [number, number, number] => [at.x + at.rx * sx + at.fx * out, at.y - sy, at.z + at.rz * sx + at.fz * out]);
        this.tube(pts, poly.closed, r, colourOf(p.colour), at.fx, at.fz);
      }
    }
  }

  /** A neon tube along a polyline in a sign's plane: a square section turned 45°, so a ridge faces the street. */
  private tube(pts: [number, number, number][], closed: boolean, r: number, colour: THREE.Color, fx: number, fz: number) {
    const m = this.mesh;
    const n = pts.length;
    if (n < 2) return;
    const ring: number[] = [];
    for (let i = 0; i < n; i++) {
      const a = pts[closed ? (i - 1 + n) % n : Math.max(0, i - 1)];
      const b = pts[closed ? (i + 1) % n : Math.min(n - 1, i + 1)];
      // Along the tube (in the sign's plane), then across it in the plane: across = facing x along.
      let tx = b[0] - a[0];
      let ty = b[1] - a[1];
      let tz = b[2] - a[2];
      const tl = Math.hypot(tx, ty, tz) || 1;
      tx /= tl; ty /= tl; tz /= tl;
      const sx = -fz * ty;
      const sy = fz * tx - fx * tz;
      const sz = fx * ty;
      const [px, py, pz] = pts[i];
      ring.push(
        m.vert(px + fx * r, py, pz + fz * r, colour, 0, 0, 0, Facade.Neon),
        m.vert(px + sx * r, py + sy * r, pz + sz * r, colour, 0, 0, 0, Facade.Neon),
        m.vert(px - fx * r, py, pz - fz * r, colour, 0, 0, 0, Facade.Neon),
        m.vert(px - sx * r, py - sy * r, pz - sz * r, colour, 0, 0, 0, Facade.Neon),
      );
    }
    for (let i = 0; i < (closed ? n : n - 1); i++) {
      const a = i * 4;
      const b = ((i + 1) % n) * 4;
      for (let k = 0; k < 4; k++) {
        m.quad(ring[a + k], ring[b + k], ring[b + ((k + 1) % 4)], ring[a + ((k + 1) % 4)]);
        this.quads++;
      }
    }
  }
}

/**
 * Cap heights of a sign's lines: the main line raised to `floor` if it is smaller, then all scaled
 * down together so the widest fits `maxWidth` and the stack (1.55 caps a line) `maxHeight`. Null
 * when the main line would end up under MIN_LEGIBLE_CAP (or the room is nil): the sign goes without
 * lettering rather than a sliver or a negative size, which the tile's em field would wrap into tens
 * of metres.
 */
function fitLines(kit: Kit, lines: LetterLine[], maxWidth: number, fallbackSize: number, floor = 0, maxHeight = Infinity): number[] | null {
  if (!lines.length) return [];
  let sizes = lines.map((l) => l.size ?? fallbackSize);
  const main = Math.max(...sizes);
  // A size read from the photo is the sign's real size: only unsized lettering is raised to the floor.
  if (main < floor && lines.every((l) => l.size === undefined)) sizes = sizes.map((s) => (s * floor) / main);
  const widest = Math.max(...lines.map((l, i) => kit.lineWidth(l, sizes[i])));
  const tall = sizes.reduce((a, s) => a + s * 1.55, 0);
  const k = Math.min(1, maxWidth / widest, maxHeight / tall);
  const fitted = sizes.map((s) => s * k);
  return Math.max(...fitted) >= MIN_LEGIBLE_CAP ? fitted : null;
}

/**
 * A sign's lines laid out to fit (fitLines): as recorded, else a word to a line, else (`stack`, a
 * tall narrow blade) a letter to a line. A later layout is taken when the earlier fit none, or when
 * it reads `gain` times bigger.
 */
function fitLayout(kit: Kit, lines: LetterLine[], maxWidth: number, fallbackSize: number, floor: number, maxHeight: number, gain: number, stack: boolean) {
  const layouts = [lines];
  const words = lines.flatMap((l) => l.text.split(/\s+/).filter(Boolean).map((text) => ({ ...l, text })));
  if (words.length > lines.length) layouts.push(words);
  if (stack) layouts.push(lines.flatMap((l) => [...l.text.replace(/\s+/g, '')].map((text) => ({ ...l, text }))));
  let best: { lines: LetterLine[]; sizes: number[] } | null = null;
  for (const layout of layouts) {
    const sizes = fitLines(kit, layout, maxWidth, fallbackSize, floor, maxHeight);
    if (sizes && (!best || Math.max(...sizes) > Math.max(...best.sizes) * gain)) best = { lines: layout, sizes };
  }
  return best;
}

/** A derived blade's least distance from any other blade, m. */
const BLADE_GAP = 2.4;

/** A host's sign band over its glass, m: its recorded facade's, else the kit's default. */
const bandOf = (ground?: FacadeGround) => (ground ? ground.band - ground.head : 1.2);

/**
 * Every frontage's look: its record's signs (and awning), or, with no recorded signs, one derived
 * from its category and known branding (signlook.ts). Walking each wall left to right, a derived
 * look is re-rolled while it repeats its left neighbour's template or a recorded right neighbour's.
 */
export function looksOf(
  frontages: Frontage[],
  records: Record<string, StorefrontRecord>,
  grounds: Map<number, FacadeGround> = new Map(),
  /** Whether a point is inside a building (storefronts.ts builtUp): derived blades keep clear of them. */
  built?: (x: number, z: number) => boolean,
): Map<Frontage, Look> {
  const out = new Map<Frontage, Look>();
  const walls = new Map<string, Frontage[]>();
  for (const fr of frontages) {
    const k = `${fr.run.host}|${fr.run.ax}|${fr.run.az}|${fr.run.dx}`;
    const list = walls.get(k);
    if (list) list.push(fr);
    else walls.set(k, [fr]);
  }
  const recordedLook = (r: StorefrontRecord | undefined): Look | null => {
    if (r?.signs) return { signs: r.signs, derived: false, template: templateOf(r.signs, r.awning) };
    if (r?.awning?.valance && r.awning.type !== 'none') return { signs: [], derived: false, template: templateOf([], r.awning) };
    return null;
  };
  // Where blades hang (a point 0.9 m out from the wall), recorded ones first: a derived blade keeps
  // BLADE_GAP from every other, or the two would touch and each would face into the other.
  const bladeAt = (fr: Frontage, m: number): [number, number] => {
    const t = fr.t0 + m;
    return [fr.run.ax + fr.run.dx * t - fr.run.dz * 0.9, fr.run.az + fr.run.dz * t + fr.run.dx * 0.9];
  };
  const blades: [number, number][] = [];
  for (const fr of frontages) {
    for (const s of records[fr.business.key]?.signs ?? []) if (s.kind === 'blade') blades.push(bladeAt(fr, (fr.t1 - fr.t0) * (s.at ?? 0.5)));
  }
  for (const list of walls.values()) {
    list.sort((a, b) => a.t0 - b.t0);
    list.forEach((fr, i) => {
      const r = records[fr.business.key];
      const own = recordedLook(r);
      if (own) { out.set(fr, own); return; }
      const ground = grounds.get(fr.run.host);
      const share = fr.t1 - fr.t0;
      const input: LookInput = {
        key: fr.business.key, name: fr.business.name, kind: fr.business.kind, record: r, share,
        door: THREE.MathUtils.clamp((fr.door - fr.t0) / Math.max(share, 0.1), 0.1, 0.9), band: bandOf(ground),
        secondary: fr.secondary, facadeAwnings: !!ground?.awnings,
        bladeRoom: (m) => {
          // Not by either end of the wall run, where its wall turns (a corner, a chamfer, a jog out)...
          if (fr.t0 + m < BLADE_GAP || fr.run.length - fr.t0 - m < BLADE_GAP) return false;
          const [x, z] = bladeAt(fr, m);
          if (blades.some(([bx, bz]) => Math.abs(bx - x) < BLADE_GAP && Math.abs(bz - z) < BLADE_GAP && Math.hypot(bx - x, bz - z) < BLADE_GAP)) return false;
          // ...clear of every other blade and every other shop's front (its awning or sign would sit beside the face)...
          for (const o of frontages) {
            if (o === fr) continue;
            const ox = o.run.ax + o.run.dx * o.t0, oz = o.run.az + o.run.dz * o.t0;
            const len = o.t1 - o.t0;
            if (Math.abs(ox - x) > len + 3 || Math.abs(oz - z) > len + 3) continue;
            const t = THREE.MathUtils.clamp((x - ox) * o.run.dx + (z - oz) * o.run.dz, 0, len);
            if (Math.hypot(ox + o.run.dx * t - x, oz + o.run.dz * t - z) < BLADE_GAP) return false;
          }
          // ...and of every building beside its faces, about its middle out from the wall.
          return !built || [-1.6, -1, 1, 1.6].every((d) => !built(x + fr.run.dx * d, z + fr.run.dz * d));
        },
      };
      const left = i > 0 ? out.get(list[i - 1])?.template : undefined;
      const right = i + 1 < list.length ? recordedLook(records[list[i + 1].business.key])?.template : undefined;
      let look = deriveLook(input, signName(fr.business.name));
      for (let attempt = 1; attempt < 8 && (look.template === left || look.template === right); attempt++) look = deriveLook(input, signName(fr.business.name), attempt);
      for (const s of look.signs) if (s.kind === 'blade') blades.push(bladeAt(fr, share * (s.at ?? 0.5)));
      out.set(fr, look);
    });
  }
  return out;
}

export interface Drawn {
  drawn: number;
  recorded: number;
  traced: number;
  quads: number;
  runs: LetterRun[];
  layers: ArtLayer[];
  artVerts: Map<number, number>;
  /** Every recorded sign on a frontage, as drawn or why not (storefront-signs.json). */
  placed: PlacedSign[];
}

/**
 * Draw every frontage's parts into `mesh` (visual only: the taxi drives under awnings and blades).
 * `hosts` gives each host outline's roof height and whether it stands over a passage. On a host with
 * a recorded facade (`grounds`, facades.ts) the facade has drawn the shopfronts: its businesses keep
 * their signs, hung over its glass, and the facade's awnings (when it records any) replace theirs.
 * `landmarks` is the hand-built landmarks' traced art, paged with the signs'.
 */
export function drawStorefronts(
  mesh: MeshData,
  frontages: Frontage[],
  records: Record<string, StorefrontRecord>,
  glyphs: GlyphAtlas,
  terrain: Float32Array,
  hosts: Map<number, HostInfo>,
  grounds: Map<number, FacadeGround> = new Map(),
  built?: (x: number, z: number) => boolean,
  landmarks: LandmarkArt[] = [],
): Drawn {
  const kit = new Kit(mesh, glyphs);
  const looks = looksOf(frontages, records, grounds, built);
  let drawn = 0;
  let recorded = 0;
  let traced = 0;
  // Signs lettered on a recorded facade's own awnings, by awning (drawn with it, after the frontages).
  const facadeLettering = new Map<object, AwningSign[]>();
  const plans: Plan[] = [];
  mesh.visualOnly(() => {
    for (const fr of frontages) {
      const host = hosts.get(fr.run.host);
      const r = records[fr.business.key];
      if (!host || host.skip) { missAll(kit, fr, r, looks.get(fr)!, host ? 'its building bridges a street' : 'its building is not drawn'); continue; }
      const { run } = fr;
      // A street passing under the building (its passage): no shopfront where the wall mostly opens over it.
      const passage = host.passage;
      if (passage) {
        let over = 0, n = 0;
        for (let t = fr.t0 + 0.5; t < fr.t1; t += 1, n++) if (passageLintel(run.ax + run.dx * t, run.az + run.dz * t, passage) !== null) over++;
        if (over * 2 > n) { missAll(kit, fr, r, looks.get(fr)!, 'its wall opens over a street passing under the building'); continue; }
      }
      const nx = -run.dz;
      const nz = run.dx;
      const mid = (fr.t0 + fr.t1) / 2;
      const gx = run.ax + run.dx * mid + nx * 1.2;
      const gz = run.az + run.dz * mid + nz * 1.2;
      const g = Math.min(
        sampleGrid(terrain, gx, gz),
        sampleGrid(terrain, run.ax + run.dx * fr.t0 + nx * 1.2, run.az + run.dz * fr.t0 + nz * 1.2),
        sampleGrid(terrain, run.ax + run.dx * fr.t1 + nx * 1.2, run.az + run.dz * fr.t1 + nz * 1.2),
      );
      if (host.top - g < 3) { missAll(kit, fr, r, looks.get(fr)!, `its building is ${(host.top - g).toFixed(1)} m tall over the sidewalk`); continue; }
      const f: Frame = { ax: run.ax, az: run.az, dx: run.dx, dz: run.dz, nx, nz, g, t0: fr.t0, t1: fr.t1, len: run.length };
      plans.push(planFrontage(kit, f, fr, r, looks.get(fr)!, host.top - g, grounds.get(fr.run.host), facadeLettering));
      drawn++;
      if (r) recorded++;
      if (r?.signs?.some((s) => s.art?.length)) traced++;
    }
    // The facades' awnings, their shapes now that every sign lettered on them is known.
    const facadeAwnings = [...grounds.values()].flatMap((ground) => (ground.awnings ?? []).map((a) => {
      const signs = facadeLettering.get(a) ?? [];
      return { a, signs, shape: awningShape(a.awning, a.g, ground.head, signs) };
    }));
    // Upstairs and basement tenants' plaques last, so they keep clear of every sign on their wall.
    plans.sort((a, b) => +a.fr.secondary - +b.fr.secondary);
    for (const plan of plans) {
      const { f } = plan;
      // What hangs in front of this frontage's wall: its own awning, and the facade's awnings on this wall.
      const covers: Cover[] = plan.awning ? [plan.awning] : [];
      for (const { a, shape } of facadeAwnings) {
        if (a.dx * f.dx + a.dz * f.dz < 0.99 || Math.abs((a.ax - f.ax) * f.dz - (a.az - f.az) * f.dx) > 1.5) continue;
        const along = (a.ax - f.ax) * f.dx + (a.az - f.az) * f.dz;
        covers.push({ t0: along + a.t0, t1: along + a.t1, shape });
      }
      drawFrontage(kit, plan, covers);
    }
    for (const { a, signs, shape } of facadeAwnings) {
      drawAwning(kit, { ax: a.ax, az: a.az, dx: a.dx, dz: a.dz, nx: -a.dz, nz: a.dx, g: a.g, t0: a.t0, t1: a.t1 }, a.awning, a.t0, a.t1, shape, signs);
    }
    for (const a of landmarks) kit.art(a.pieces, a.at, a.lit ? LIT_FACE : 0);
  });
  return { drawn, recorded, traced, quads: kit.quads, runs: kit.runs, layers: kit.layers, artVerts: kit.artVerts, placed: kit.placed };
}

/** A frontage not drawn: its recorded signs are reported missing. */
function missAll(kit: Kit, fr: Frontage, r: StorefrontRecord | undefined, look: Look, why: string) {
  if (look.derived) return;
  const { run } = fr;
  const f = { ax: run.ax, az: run.az, dx: run.dx, dz: run.dz, nx: -run.dz, nz: run.dx } as Frame;
  look.signs.forEach((s, i) => kit.missSign(why, kit.signRef(fr, f, i, s.kind, s.lines, fr.t0 + (fr.t1 - fr.t0) * (s.at ?? 0.5))));
  if (r?.awning?.valance && r.awning.type !== 'none') kit.missSign(why, kit.signRef(fr, f, -1, 'valance', [r.awning.valance], (fr.t0 + fr.t1) / 2));
}

/** A frontage ready to draw: its signs on the wall, and its own awning with the signs lettered on it. */
interface Plan {
  f: Frame;
  fr: Frontage;
  r: StorefrontRecord | undefined;
  look: Look;
  wallHeight: number;
  ground: FacadeGround | undefined;
  head: number;
  /** Signs drawn on the wall (or, for an upstairs tenant, none: its plaque is drawn by drawFrontage). */
  wall: { s: SignRecord; t: number; ref: SignRef | null }[];
  /** Its own awning (not a facade's), where it spans, its shape and what is lettered on it. */
  awning?: Cover & { a: AwningRecord; signs: AwningSign[]; valance: SignRef | null };
}

/** An awning or canopy over a wall, from t0 to t1 along the wall's frame. */
interface Cover { t0: number; t1: number; shape: AwningShape }

/**
 * Where a frontage's signs go: on its wall, on its own awning, or on the facade's awning nearest them
 * (added to `facadeLettering`, so the facade's awnings are shaped for every sign on them before
 * anything is drawn).
 */
function planFrontage(
  kit: Kit, f: Frame, fr: Frontage, r: StorefrontRecord | undefined, look: Look, wallHeight: number, ground: FacadeGround | undefined,
  facadeLettering: Map<object, AwningSign[]>,
): Plan {
  const share = f.t1 - f.t0;
  const at = (x: number) => f.t0 + share * x;
  const sf = ground ? undefined : r?.storefront;
  const head = ground ? ground.head : Math.min(sf?.head ?? DEFAULT_HEAD, wallHeight - 1.2);
  const plan: Plan = { f, fr, r, look, wallHeight, ground, head, wall: [] };
  if (fr.secondary) return plan;
  const awning = r?.awning ?? look.awning;
  let ownAwning = awning && awning.type !== 'none' && !ground?.awnings ? awning : undefined;
  const onAwning: AwningSign[] = [];
  /** The facade's awning on this wall nearest `t` (within 3 m of it), and where along it. */
  const facadeAwning = (t: number) => {
    const x = f.ax + f.dx * t;
    const z = f.az + f.dz * t;
    let best: { fa: NonNullable<FacadeGround['awnings']>[number]; along: number; off: number } | null = null;
    for (const fa of ground?.awnings ?? []) {
      if (fa.dx * f.dx + fa.dz * f.dz < 0.99 || Math.abs((x - fa.ax) * fa.dz - (z - fa.az) * fa.dx) > 1.5) continue;
      const along = (x - fa.ax) * fa.dx + (z - fa.az) * fa.dz;
      const off = Math.max(fa.t0 - along, along - fa.t1, 0);
      if (off < 3 && (!best || off < best.off)) best = { fa, along, off };
    }
    return best;
  };
  const toFacade = (best: NonNullable<ReturnType<typeof facadeAwning>>, s: SignRecord, ref: SignRef | null) => {
    const { fa } = best;
    const half = Math.min((s.width ?? 0) / 2, (fa.t1 - fa.t0) / 2);
    const list = facadeLettering.get(fa) ?? [];
    list.push({ s, t: THREE.MathUtils.clamp(best.along, fa.t0 + half, fa.t1 - half), ref });
    facadeLettering.set(fa, list);
  };
  for (const [i, s] of look.signs.entries()) {
    const t = at(s.at ?? 0.5);
    const ref = look.derived ? null : kit.signRef(fr, f, i, s.kind, s.lines, t);
    if (s.mount === 'awning') {
      // Lettered on the awning: the record's own, or the facade's awning on this wall nearest the sign
      // (the sign slides along to sit on it). With no facade awning there, the record's own awning
      // carries it after all: nothing of the facade's stands in its place.
      if (!ownAwning) {
        const best = facadeAwning(t);
        if (best) { toFacade(best, s, ref); continue; }
        if (awning && awning.type !== 'none') ownAwning = awning;
      }
      if (ownAwning) { onAwning.push({ s, t, ref }); continue; }
    }
    plan.wall.push({ s, t, ref });
  }
  // The record's valance lettering: on its own awning, or where the facade's awnings stand in its
  // place, lettered on the one nearest the shop's middle.
  const mid = (f.t0 + f.t1) / 2;
  const valance = r?.awning?.valance && r.awning.type !== 'none' && !look.derived ? kit.signRef(fr, f, -1, 'valance', [r.awning.valance], mid) : null;
  if (r?.awning?.valance && r.awning.type !== 'none' && !ownAwning) {
    const best = facadeAwning(mid);
    const lettering: SignRecord = { kind: 'wall', lines: [r.awning.valance], src: r.awning.src, date: r.awning.date };
    if (best) toFacade(best, lettering, valance);
    else kit.missSign('no awning of its own or of the facade to letter', valance);
  }
  if (ownAwning) {
    const t0 = at(ownAwning.from ?? 0.04), t1 = at(ownAwning.to ?? 0.96);
    plan.awning = { a: ownAwning, t0, t1, shape: awningShape(ownAwning, f.g, head, onAwning), signs: onAwning, valance: ownAwning === r?.awning ? valance : null };
  }
  return plan;
}

function drawFrontage(kit: Kit, plan: Plan, covers: Cover[]) {
  const { f, fr, r, look, wallHeight, ground, head } = plan;
  const share = f.t1 - f.t0;
  const at = (x: number) => f.t0 + share * x;
  const sf = ground ? undefined : r?.storefront;
  const g = f.g;
  if (fr.secondary) {
    // A basement or upstairs door: a plaque beside it (the record's first sign's lettering and board).
    let lines = look.signs[0]?.lines ?? [{ text: signName(fr.business.name), style: 'sans' as const, colour: FALLBACK_INK }];
    const board = look.signs[0]?.board ?? FALLBACK_BOARD;
    const door = (f.t0 + f.t1) / 2;
    kit.current = look.derived || !look.signs.length ? null : kit.signRef(fr, f, 0, 'plaque', lines, door);
    const fit = fitLayout(kit, lines, Math.max(0.6, share - 0.3), 0.13, 0, Infinity, Infinity, false);
    if (!fit) { kit.missSign('no legible fit on its share'); return; }
    const { sizes } = fit;
    lines = fit.lines;
    const h = sizes.reduce((s, x) => s + x * 1.6, 0.16);
    const w = Math.max(...lines.map((l, i) => kit.lineWidth(l, sizes[i]))) + 0.2;
    // Beside the door, clear of the signs already on the wall: several upstairs tenants of one door
    // stack their plaques down it (a directory), then up, then in columns either side.
    const step = h + 0.06;
    const ys = [0, -1, -2, 1, 2, 3].map((k) => g + PLAQUE_Y + k * step).filter((y) => y >= g + 0.9);
    const ts = [0, -1, 1, -2, 2].map((k) => door + k * (w + 0.1)).filter((t) => f.len === undefined || (t - w / 2 >= 0 && t + w / 2 <= f.len));
    const spots = ts.flatMap((t) => ys.map((y) => [t, y]));
    const [t, y0] = spots.find(([t, y]) => !kit.covered(f, t - w / 2, t + w / 2, y, y + h)) ?? [door, ys[0]];
    kit.box(f, t - w / 2, t + w / 2, y0, y0 + h, WALL_LIFT, 0.09, colourOf(board), undefined, { flags: 0, ends: false });
    kit.claim(f, t - w / 2, t + w / 2, y0, y0 + h);
    kit.placeSign({ x: f.ax + f.dx * t + f.nx * 0.1, y: y0 + h / 2, z: f.az + f.dz * t + f.nz * 0.1, rx: f.dx, rz: f.dz, fx: f.nx, fz: f.nz, w, h });
    let y = y0 + h - 0.08;
    lines.forEach((l, i) => {
      y -= sizes[i] * 0.8;
      kit.line(l, sizes[i], f.ax + f.dx * t + f.nx * 0.1, y, f.az + f.dz * t + f.nz * 0.1, f.nx, f.nz, 0);
      y -= sizes[i] * 0.8;
    });
    return;
  }

  // Shopfront: surround, bulkhead, glass.
  if (sf) {
    // The surround runs up through the sign band, and behind any lettering painted on it.
    const lettered = look.signs.filter((s) => s.kind === 'channel' || s.kind === 'wall').map((s) => (s.y ?? head + 0.12) + (s.height ?? (s.lines ?? []).reduce((a, l) => a + (l.size ?? 0.34) * 1.55, 0)) + 0.25);
    const top = Math.min(Math.max(head + 1.2, ...lettered), wallHeight - 0.3);
    if (sf.surround) kit.panel(f, f.t0 + 0.05, f.t1 - 0.05, g - 0.3, g + top, WALL_LIFT, colourOf(sf.surround), Facade.Plain + 16);
    const glassW = Math.max(1.2, share * Math.min(1, sf.glazing) - 0.3);
    const gc = (f.t0 + f.t1) / 2;
    const g0 = gc - glassW / 2;
    const bh = sf.bulkhead?.height ?? 0;
    if (sf.bulkhead && bh > 0) kit.box(f, g0, g0 + glassW, g - 0.3, g + bh, WALL_LIFT, 0.14, colourOf(sf.bulkhead.colour));
    const H = head - bh;
    const doorU = THREE.MathUtils.clamp(sf.door * glassW, 0.6, glassW - 0.6);
    // Seed: door centre (dm) * 64 + glass height (dm); the shader reads the panel width from w.
    const seed = (Math.round(doorU * 10) * 64 + Math.min(63, Math.round(H * 10))) / 1000;
    const kind = Facade.ShopGlass + 16 * Math.min(4095, Math.round(glassW * 10));
    kit.panel(f, g0, g0 + glassW, g + bh, g + head, 0.08, colourOf(sf.frame), kind, 0, glassW, 0, H, seed);
  }

  // Signs: the record's (an empty list: the door carries no sign, like the Pink Door's, or its sign is
  // built by hand, like a theatre's marquee), or derived (looksOf). On a recorded facade an unsized
  // wall sign's letters fill about half its sign band, as Broadway's shop signs do.
  const cap = ground ? THREE.MathUtils.clamp((ground.band - ground.head) * 0.45, MIN_CAP, 0.6) : MIN_CAP;
  for (const { s, t, ref } of plan.wall) {
    kit.current = ref;
    drawSign(kit, f, s, t, head, wallHeight, share, cap, covers);
  }
  const own = plan.awning;
  if (own) drawAwning(kit, f, own.a, own.t0, own.t1, own.shape, own.signs, own.valance);
  for (const e of r?.extras ?? []) {
    const t0 = at(e.from ?? 0.05);
    const t1 = at(e.to ?? 0.95);
    if (e.kind === 'string_lights') {
      // Warm bulbs along the head of the glass, glowing at night.
      const bulb = colourOf(e.colours?.[0] ?? '#ffd8a0');
      for (let t = t0; t <= t1; t += 0.35) kit.panel(f, t - 0.04, t + 0.04, g + head - 0.12, g + head - 0.04, 0.16, bulb, Facade.Neon);
    } else if (e.kind === 'neon_tubes') {
      const tube = colourOf(e.colours?.[0] ?? '#ff3b4a');
      kit.panel(f, t0, t1, g + head + 0.05, g + head + 0.1, 0.12, tube, Facade.Neon);
    } else if (e.kind === 'mural' && e.colours?.length) {
      // A mural as bands of its main colours, under the sign band.
      const n = e.colours.length;
      for (let i = 0; i < n; i++) kit.panel(f, t0 + ((t1 - t0) * i) / n, t0 + ((t1 - t0) * (i + 1)) / n, g + 0.2, g + Math.min(wallHeight - 0.8, head + 0.4), WALL_LIFT + 0.01, colourOf(e.colours[i]), Facade.Plain + 16);
    }
  }
}

function drawSign(kit: Kit, f: Frame, s: SignRecord, t: number, head: number, wallHeight: number, share: number, minCap = MIN_CAP, covers: Cover[] = []) {
  const g = f.g;
  const art = s.art?.length ? s.art : null;
  const [artW, artH] = art ? artSize(art) : [0, 0];
  const flags = s.lit ? LIT_FACE | (s.lit === 'bright' ? BRIGHT : 0) : 0;
  // Lines with no legible fit are left off; a sign left with neither lines nor art is not drawn.
  const signLines = s.lines ?? [];
  if (s.kind === 'blade') {
    // Projecting from the wall, lettered on both faces; never lower than a box truck. Unmeasured, it
    // reaches out a blade's real reach (or as far as its lettering needs, up to 1.6 m) and is about
    // as tall as it reaches.
    const real = SIGN_SIZES.blade;
    const maxW = s.width ?? (art ? artW : 1.6);
    // A narrow blade's name that would shrink across it runs a word to a line, or (a tall one) a letter to a line.
    const fit = fitLayout(kit, signLines, maxW - Math.min(0.2, maxW * 0.2), real.cap, MIN_BLADE_CAP, s.height === undefined ? Infinity : s.height - 0.1, 1.25, s.height !== undefined && s.height > maxW);
    const sizes = fit?.sizes ?? [];
    const lines = fit?.lines ?? [];
    if (!lines.length && !art) { kit.missSign('no lettering fits legibly'); return; }
    const textH = sizes.reduce((a, x) => a + x * 1.55, 0);
    const width = s.width ?? (art ? artW : Math.min(1.6, Math.max(real.reach!, Math.max(...lines.map((l, i) => kit.lineWidth(l, sizes[i]))) + 0.3)));
    const height = s.height ?? (art ? artH : Math.max(textH + 0.3, Math.min(real.height!, width)));
    let y0 = g + Math.max(3.0, Math.min(s.y ?? head + real.lift, wallHeight - height - 0.3));
    // Over any awning under its bracket, where the wall has the room: it would stand through it.
    for (const c of covers) if (t > c.t0 && t < c.t1 && y0 < c.shape.yIn + 0.05 && c.shape.yIn + 0.05 + height <= g + wallHeight - 0.3) y0 = c.shape.yIn + 0.05;
    const o0 = 0.3;
    const o1 = o0 + width;
    // The board in the wall's own frame: its faces look along ±d.
    if (s.board || !art) kit.box(f, t - 0.06, t + 0.06, y0, y0 + height, o0, o1, colourOf(s.board ?? FALLBACK_BOARD), undefined, { flags, ends: true });
    // The bracket: an arm along the board's top from the wall, and a knee brace from the wall above to it.
    const iron = colourOf('#2b2b2b');
    const top = y0 + height;
    kit.box(f, t - 0.025, t + 0.025, top, top + 0.05, 0.02, o1 + 0.08, iron);
    kit.bar(f, t, 0.02, top + 0.4, (o0 + o1) / 2, top + 0.04, 0.035, iron);
    const oc = (o0 + o1) / 2;
    for (const side of [1, -1]) {
      const fx = f.dx * side;
      const fz = f.dz * side;
      const cx = f.ax + f.dx * (t + side * 0.06) + f.nx * oc;
      const cz = f.az + f.dz * (t + side * 0.06) + f.nz * oc;
      if (art) {
        // Right as seen facing this face: (fz, -fx); the art's origin is the board face's top-left.
        kit.art(art, { x: cx - fz * (width / 2), y: y0 + height, z: cz + fx * (width / 2), rx: fz, rz: -fx, fx, fz }, flags);
      }
      let y = y0 + height / 2 + textH / 2;
      lines.forEach((l, i) => {
        y -= sizes[i] * 0.775;
        kit.line(l, sizes[i], cx + fx * 0.015, y, cz + fz * 0.015, fx, fz, flags);
        y -= sizes[i] * 0.775;
      });
    }
    if (s.tube) {
      const tube = colourOf(s.tube);
      for (const side of [1, -1]) {
        const tt = t + side * 0.08;
        kit.box(f, tt - 0.015, tt + 0.015, y0 + 0.06, y0 + 0.1, o0 + 0.06, o1 - 0.06, tube, Facade.Neon);
        kit.box(f, tt - 0.015, tt + 0.015, y0 + height - 0.1, y0 + height - 0.06, o0 + 0.06, o1 - 0.06, tube, Facade.Neon);
      }
    }
    kit.claim(f, t - 0.1, t + 0.1, y0, y0 + height + 0.4);
    kit.placeSign({ x: f.ax + f.dx * t + f.nx * oc, y: y0 + height / 2, z: f.az + f.dz * t + f.nz * oc, rx: f.nx, rz: f.nz, fx: f.dx, fz: f.dz, w: width, h: height, half: 0.06, both: true });
    return;
  }
  // Signs flat on the wall: boards and cabinets; letters built out from it (channel), painted on it
  // (wall) or neon on it; vinyl on the glass and neon hung behind it (window).
  const window = s.kind === 'window' || (s.kind === 'neon' && s.mount === 'window');
  const boardless = s.kind === 'channel' || s.kind === 'wall' || s.kind === 'neon' || s.kind === 'window';
  const real = SIGN_SIZES[window ? 'window' : s.kind];
  const margin = boardless ? 0 : 0.12;
  const fitIn = (room: number) => fitLayout(kit, signLines, Math.min(s.width ?? room - 0.4, room - 0.2) - (boardless ? 0 : 0.3), real.cap, window ? 0 : minCap, s.height === undefined ? Infinity : s.height - margin, Infinity, false);
  // Its share of the wall is the matcher's estimate: a sign that fits no legible way on a sliver of a
  // share spreads along its wall (centred where it was, within the wall's ends).
  let fit = fitIn(share);
  let lo = f.t0, hi = f.t1;
  if (!fit && signLines.length && f.len !== undefined && f.len > share) {
    fit = fitIn(f.len);
    if (fit) { lo = 0; hi = f.len; share = f.len; }
  }
  const sizes = fit?.sizes ?? [];
  const lines = fit?.lines ?? [];
  // A plain board (a shop's coloured band) needs its record's size.
  if (!lines.length && !art && (boardless || !s.board || !s.width || !s.height)) { kit.missSign(signLines.length || boardless ? 'no lettering fits legibly' : 'a plain board needs its width and height'); return; }
  const textH = sizes.reduce((a, x) => a + x * 1.55, 0);
  const width = s.width ?? (art ? artW : Math.min(share - 0.2, Math.max(...lines.map((l, i) => kit.lineWidth(l, sizes[i]))) + (boardless ? 0 : 0.4)));
  // An unmeasured board is at least its kind's real height (a lightbox cabinet, a fascia board).
  const unsized = signLines.every((l) => l.size === undefined);
  const height = s.height ?? (art ? artH : Math.max(textH + (boardless ? 0 : 0.25), !boardless && unsized ? real.height ?? 0 : 0));
  // A sign may stand up past a low building's parapet, as Big Mario's box does.
  let y0 = g + Math.min(s.y ?? (window ? head - height - 0.3 : head + real.lift), wallHeight + 0.8 - height);
  const half = width / 2;
  const tc = THREE.MathUtils.clamp(t, lo + half + 0.05, hi - half - 0.05);
  // Clear of the awnings and canopies in front of it: seen over the front edge from across the street
  // (SIGHT m out at eye height) and standing above the awning's top at the wall, it stays; else it is
  // lifted till it is, or, behind a canopy, stood on the canopy's front edge (a box on a corner
  // canopy, as Carmelo's is).
  for (const c of covers) {
    if (Math.min(c.t1, tc + half) - Math.max(c.t0, tc - half) < 0.1) continue;
    const eye = g + EYE_HEIGHT;
    if (window) {
      // Lettering on the glass reads under the valance from the sidewalk's far side (NEAR m out).
      const under = eye + ((c.shape.yOut - c.shape.valH - eye) * NEAR) / (NEAR - c.shape.depth);
      if (y0 + height > under) y0 = Math.max(g + 0.9, under - height);
      continue;
    }
    const need = Math.max(c.shape.yIn + 0.05, eye + ((c.shape.yOut - eye) * SIGHT) / (SIGHT - c.shape.depth));
    if (y0 >= need) continue;
    if (c.shape.canopy) {
      const out = Math.max(0, c.shape.depth - 0.3);
      f = { ...f, ax: f.ax + f.nx * out, az: f.az + f.nz * out };
      y0 = c.shape.yOut;
    } else y0 = need;
  }
  let face = 0.1;
  let returns = false;
  if (!boardless) {
    const depth = s.kind === 'box' || s.kind === 'marquee' ? 0.25 : 0.08;
    kit.box(f, tc - half, tc + half, y0, y0 + height, WALL_LIFT, WALL_LIFT + depth, colourOf(s.board ?? FALLBACK_BOARD), undefined, { flags, ends: false });
    face = WALL_LIFT + depth + 0.03;
    if (s.frame) {
      // A cabinet's rim round its face.
      const rim = colourOf(s.frame);
      const e = 0.05;
      const o = face - 0.025;
      kit.panel(f, tc - half, tc + half, y0 + height - e, y0 + height, o, rim, Facade.Plain + 16);
      kit.panel(f, tc - half, tc + half, y0, y0 + e, o, rim, Facade.Plain + 16);
      kit.panel(f, tc - half, tc - half + e, y0 + e, y0 + height - e, o, rim, Facade.Plain + 16);
      kit.panel(f, tc + half - e, tc + half, y0 + e, y0 + height - e, o, rim, Facade.Plain + 16);
    }
    if (s.lamps && y0 + height + 0.5 < g + wallHeight) {
      // Gooseneck lamps over a painted board: an arm out from the wall and its lamp head, lit after dark.
      const iron = colourOf('#24272a');
      const glow = colourOf(s.lamps);
      const n = Math.max(2, Math.round(width / 1.6));
      const ly = y0 + height + 0.32;
      for (let i = 0; i < n; i++) {
        const lt = tc - half + (width * (i + 0.5)) / n;
        kit.bar(f, lt, WALL_LIFT, ly - 0.2, 0.52, ly + 0.08, 0.03, iron);
        kit.box(f, lt - 0.08, lt + 0.08, ly, ly + 0.1, 0.44, 0.64, glow, Facade.Neon);
      }
    }
  } else if (window || s.kind === 'neon') {
    face = window ? 0.12 : 0.1;
    // A painted window panel or a neon's backing behind the lettering, when the record sizes one.
    if (s.board && (s.width || art || s.kind === 'neon')) kit.panel(f, tc - half, tc + half, y0, y0 + height, face - 0.015, colourOf(s.board), Facade.Lettering + 16 * (flags | BOARD_FACE));
  } else if (s.kind === 'wall') {
    face = WALL_LIFT + 0.012;
  } else {
    // Channel letters: their faces `depth` off the wall (or the raceway they are mounted on), their
    // returns behind them in a darker shade of the face, so the letters show their depth obliquely.
    let base = WALL_LIFT;
    if (s.raceway) {
      const mid = y0 + height / 2;
      kit.box(f, tc - half - 0.05, tc + half + 0.05, mid - 0.11, mid + 0.11, WALL_LIFT, WALL_LIFT + 0.08, colourOf(s.raceway));
      base += 0.08;
    }
    const depth = s.depth ?? 0.08;
    face = base + depth;
    returns = true;
  }
  const cx = f.ax + f.dx * tc + f.nx * face;
  const cz = f.az + f.dz * tc + f.nz * face;
  kit.claim(f, tc - half, tc + half, y0, y0 + height);
  kit.placeSign({ x: cx, y: y0 + height / 2, z: cz, rx: f.dx, rz: f.dz, fx: f.nx, fz: f.nz, w: width, h: height });
  if (art) {
    // Right as seen from the street is d; the art's origin is the sign face's top-left.
    kit.art(art, { x: cx - f.dx * half, y: y0 + height, z: cz - f.dz * half, rx: f.dx, rz: f.dz, fx: f.nx, fz: f.nz }, flags);
  }
  let y = y0 + height / 2 + textH / 2;
  lines.forEach((l, i) => {
    y -= sizes[i] * 0.775;
    kit.line(s.kind === 'neon' ? { ...l, neon: true } : l, sizes[i], cx, y, cz, f.nx, f.nz, flags);
    // Returns show on letters big enough to read their depth: one run of the letters at the wall.
    if (returns && sizes[i] >= 0.2) {
      const back = (s.depth ?? 0.08) - 0.004;
      kit.line({ ...l, neon: false, colour: `#${colourOf(l.colour).multiplyScalar(0.4).getHexString()}` }, sizes[i], cx - f.nx * back, y, cz - f.nz * back, f.nx, f.nz, 0);
    }
    y -= sizes[i] * 0.775;
  });
  if (s.tube) {
    const tube = colourOf(s.tube);
    kit.panel(f, tc - half + 0.05, tc + half - 0.05, y0 + 0.05, y0 + 0.09, face + 0.01, tube, Facade.Neon);
    kit.panel(f, tc - half + 0.05, tc + half - 0.05, y0 + height - 0.09, y0 + height - 0.05, face + 0.01, tube, Facade.Neon);
  }
}

/** A lit canopy's underside (tint, and its daylight lift and night light x1000, Facade.Lit) and the bulbs along its front. */
const CANOPY_SOFFIT = new THREE.Color('#f4ead0');
const CANOPY_SOFFIT_LIGHT: [number, number] = [150, 1400];
const CANOPY_BULB = new THREE.Color('#fff0c4');
const CANOPY_BULB_SPACING = 0.9;
/** A planter canopy's plants along its top: mostly greenery, flowering here and there. */
const PLANTER_BLOOMS = ['#4f7a3a', '#5e8a40', '#d0508a', '#4a7034', '#f0c040', '#5a8a3c', '#9a5ac8', '#557f3a'].map((c) => new THREE.Color(c));

/** An awning's drawn shape: a canopy (flat) or not, its depth, drop and valance height (m), its front's top and its top at the wall (heights). */
interface AwningShape { canopy: boolean; depth: number; drop: number; valH: number; yOut: number; yIn: number }

/** An awning's shape over sidewalk height `g`, its valance grown to hold the signs lettered on it. */
function awningShape(a: AwningRecord, g: number, head: number, signs: AwningSign[]): AwningShape {
  const type = a.type === 'none' ? 'fixed' : a.type;
  const { depth, drop, valance } = AWNING_SHAPES[type];
  const lettering = Math.max(0, ...signs.map(({ s }) => s.height ?? (s.lines ?? []).reduce((h, l) => h + (l.size ?? SIGN_SIZES[s.kind].cap) * 1.55, 0.12)));
  const valH = Math.max(a.height ?? valance, lettering);
  const yOut = g + (a.y !== undefined ? a.y + valH : Math.max(head + 0.15 - drop, 3.0, AWNING_CLEARANCE + valH));
  return { canopy: type === 'canopy', depth: a.depth ?? depth, drop, valH, yOut, yIn: yOut + drop };
}

/** A sign lettered on an awning's front, at `t` along its frame (`ref`: a recorded sign's). */
interface AwningSign { s: SignRecord; t: number; ref: SignRef | null }

/**
 * An awning, or a canopy (a flat slab whose fascia is its valance), and the signs lettered on its
 * front: its valance grows to hold them, and hangs no lower than AWNING_CLEARANCE.
 */
function drawAwning(kit: Kit, f: Frame, a: AwningRecord, t0: number, t1: number, shape: AwningShape, signs: AwningSign[] = [], valanceRef: SignRef | null = null) {
  const g = f.g;
  const { depth, valH, yOut, yIn } = shape;
  const colour = colourOf(a.colour ?? '#6b2a2a');
  const m = kit.mesh;
  const kind = Facade.Plain + 16;
  if (shape.canopy) {
    kit.box(f, t0, t1, yOut - valH, yOut, 0.05, depth, colour, kind);
    const under = yOut - valH;
    if (a.lights) {
      // The underside lit after dark, and a row of bulbs along the front under the fascia.
      const at = (t: number, o: number) => m.vert(f.ax + f.dx * t + f.nx * o, under - 0.01, f.az + f.dz * t + f.nz * o, colour.clone().lerp(CANOPY_SOFFIT, 0.6), ...CANOPY_SOFFIT_LIGHT, 0, Facade.Lit);
      m.quad(at(t0, depth), at(t1, depth), at(t1, 0.05), at(t0, 0.05));
      kit.quads++;
      const n = Math.max(1, Math.round((t1 - t0 - 0.4) / CANOPY_BULB_SPACING));
      for (let i = 0; i <= n; i++) {
        const t = t0 + 0.2 + ((t1 - t0 - 0.4) * i) / n;
        kit.box(f, t - 0.07, t + 0.07, under - 0.16, under - 0.02, depth - 0.32, depth - 0.18, CANOPY_BULB, Facade.Neon);
      }
    }
    if (a.planters) {
      // Boxes along the top with greenery in them, flowering here and there.
      const box = colourOf(a.planters);
      kit.box(f, t0 + 0.1, t1 - 0.1, yOut, yOut + 0.45, 0.35, depth - 0.25, box);
      const n = Math.max(1, Math.round((t1 - t0 - 0.3) / 0.9));
      for (let i = 0; i < n; i++) {
        const s0 = t0 + 0.15 + ((t1 - t0 - 0.3) * i) / n;
        const s1 = t0 + 0.15 + ((t1 - t0 - 0.3) * (i + 1)) / n;
        const bloom = PLANTER_BLOOMS[(i * 7 + Math.abs(Math.round(t0))) % PLANTER_BLOOMS.length];
        kit.box(f, s0, s1, yOut + 0.45, yOut + 0.75 + 0.2 * ((i * 5) % 3) / 2, 0.45, depth - 0.35, bloom);
      }
    }
  } else {
    const stripes = a.stripe ? Math.max(1, Math.round((t1 - t0) / 0.32)) : 1;
    const stripe = a.stripe ? colourOf(a.stripe) : colour;
    const at = (t: number, o: number, y: number, c: THREE.Color) => m.vert(f.ax + f.dx * t + f.nx * o, y, f.az + f.dz * t + f.nz * o, c, 0, 0, 0, kind);
    for (let i = 0; i < stripes; i++) {
      const s0 = t0 + ((t1 - t0) * i) / stripes;
      const s1 = t0 + ((t1 - t0) * (i + 1)) / stripes;
      const c = i % 2 ? stripe : colour;
      m.quad(at(s0, 0.05, yIn, c), at(s1, 0.05, yIn, c), at(s1, depth, yOut, c), at(s0, depth, yOut, c));
      const v = c.clone().multiplyScalar(0.85);
      m.quad(at(s0, depth, yOut - valH, v), at(s1, depth, yOut - valH, v), at(s1, depth, yOut, v), at(s0, depth, yOut, v));
      kit.quads += 2;
    }
    if (a.type !== 'retractable') {
      // A fixed awning's cheeks close its ends.
      for (const t of [t0, t1]) {
        m.quad(at(t, 0.05, yIn, colour), at(t, depth, yOut, colour), at(t, depth, yOut - valH, colour), at(t, 0.05, yOut - valH, colour));
        kit.quads++;
      }
    }
  }
  if (a.posts) {
    // Columns under the front edge, down to the sidewalk (below it where the street climbs).
    const post = colourOf(a.posts.colour ?? a.colour ?? '#3a4a3e');
    const n = Math.max(1, Math.round((t1 - t0 - 0.4) / a.posts.spacing));
    for (let i = 0; i <= n; i++) {
      const t = t0 + 0.2 + ((t1 - t0 - 0.4) * i) / n;
      kit.box(f, t - 0.12, t + 0.12, g - 0.4, yOut - valH, depth - 0.4, depth - 0.16, post);
    }
  }
  if (a.valance) {
    kit.current = valanceRef;
    const size = Math.min(valH * 0.55, a.valance.size ?? valH * 0.55);
    const sizes = fitLines(kit, [a.valance], t1 - t0 - 0.2, size);
    if (sizes) {
      const tc = (t0 + t1) / 2;
      const cx = f.ax + f.dx * tc + f.nx * (depth + 0.03), cz = f.az + f.dz * tc + f.nz * (depth + 0.03);
      kit.line(a.valance, sizes[0], cx, yOut - valH / 2, cz, f.nx, f.nz, 0);
      kit.placeSign({ x: cx, y: yOut - valH / 2, z: cz, rx: f.dx, rz: f.dz, fx: f.nx, fz: f.nz, w: kit.lineWidth(a.valance, sizes[0]), h: sizes[0] });
    } else kit.missSign('no lettering fits legibly on the valance');
  }
  // Signs on its front, drawn as on a wall stood out to the valance's face, centred in its height.
  const out = depth - WALL_LIFT + 0.01;
  const front: Frame = { ...f, ax: f.ax + f.nx * out, az: f.az + f.nz * out, t0, t1 };
  for (const { s, t, ref } of signs) {
    kit.current = ref;
    const room = valH - 0.06;
    const h = Math.min(s.height ?? room, room);
    drawSign(kit, front, { ...s, mount: undefined, height: h, y: yOut - g - valH / 2 - h / 2 }, t, 0, Infinity, t1 - t0, 0);
  }
}
