/**
 * The storefront kit: parametric shopfront parts drawn from a business's look record
 * (scripts/data/storefronts.json) onto its frontage (storefronts.ts), into the building layer, so
 * they stream and batch per tile with the buildings and cost no draw call of their own.
 *
 * Parts: a ground-floor surround in the shop's paint, shop glazing with its frame, transom and
 * door (Facade.ShopGlass, drawn by the facade shader, lit from inside at night), a bulkhead, signs
 * (fascia board, lightbox, painted wall or window lettering, projecting blade, each with lettering
 * from the build-time lettering atlas: Facade.Lettering), awnings (fixed or retractable, plain or
 * striped, valance lettering), and extras (string lights and neon tubes as Facade.Neon, mural
 * bands). A business without a record still gets its own name on its own frontage: a dark fascia
 * board in sans lettering, today's storefront look, on the right wall.
 *
 * The lettering atlas (public/map/storefronts.bin) is one byte of coverage per texel, like the
 * street-blade atlas (signatlas.ts); the mesh carries each glyph quad's atlas texels and its
 * colours, so the runtime only binds the texture.
 */
import * as THREE from 'three';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { Facade } from './city.ts';
import { MeshData, sampleGrid } from './mapdata.ts';
import { fillText, Font, layoutText, Raster, type TextLayout } from './signatlas.ts';
import type { Frontage, FrontageOverride } from './storefronts.ts';

// ---------- the record ----------
export type LetterStyle = 'sans' | 'serif' | 'slab' | 'script' | 'display';
const STYLES: LetterStyle[] = ['sans', 'serif', 'slab', 'script', 'display'];
export type SignKind = 'fascia' | 'box' | 'channel' | 'window' | 'blade' | 'marquee';
const SIGN_KINDS: SignKind[] = ['fascia', 'box', 'channel', 'window', 'blade', 'marquee'];

/** Every observed field names its source (a `sources` id) and the date the source shows. */
export interface Sourced { src: string; date: string }
export interface LetterLine { text: string; style: LetterStyle; colour: string; /** Letter (cap) height, m. */ size?: number; /** Ink glows at night (neon tubes). */ neon?: boolean }
export interface SignRecord extends Sourced {
  kind: SignKind;
  lines: LetterLine[];
  /** Board or wall colour behind the lettering. */
  board?: string;
  /** Lit from inside: the whole face glows after dark (lightboxes, marquees). */
  lit?: boolean;
  /** Centre along the tenant's share, 0 = its left end seen from the street; default the middle. */
  at?: number;
  /** Board width along the wall (blade: out from the wall) and height, m; default fitted to the lettering. */
  width?: number;
  height?: number;
  /** Bottom edge above the sidewalk, m. */
  y?: number;
  /** Neon tube outline round the board. */
  tube?: string;
}
export interface AwningRecord extends Sourced {
  type: 'none' | 'fixed' | 'retractable';
  colour?: string;
  stripe?: string;
  valance?: LetterLine;
  /** Span along the share, fractions from its left end. */
  from?: number;
  to?: number;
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
export interface SourceRecord { title: string; url: string; author?: string; licence: string; date: string }
export interface StorefrontData { sources: Record<string, SourceRecord>; records: Record<string, StorefrontRecord> }

const DATA_FILE = new URL('../data/storefronts.json', import.meta.url);
const HEX = /^#[0-9a-f]{6}$/i;

/** The look records, with every problem (bad colour, unknown source, bad style) listed, not thrown. */
export function loadRecords(): StorefrontData & { problems: string[] } {
  const data = JSON.parse(readFileSync(DATA_FILE, 'utf8')) as StorefrontData;
  const problems: string[] = [];
  for (const [key, r] of Object.entries(data.records)) {
    const where = `${key} (${r.name})`;
    const sourced = (field: string, s: Sourced) => {
      if (!data.sources[s.src]) problems.push(`${where}: ${field} cites unknown source ${s.src}`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s.date)) problems.push(`${where}: ${field} has no date`);
    };
    const colour = (field: string, c: string | undefined) => {
      if (c !== undefined && !HEX.test(c)) problems.push(`${where}: ${field} colour ${c} is not #rrggbb`);
    };
    const line = (field: string, l: LetterLine) => {
      if (!STYLES.includes(l.style)) problems.push(`${where}: ${field} style ${l.style}`);
      colour(field, l.colour);
    };
    r.signs?.forEach((s, i) => {
      sourced(`sign ${i}`, s);
      if (!SIGN_KINDS.includes(s.kind)) problems.push(`${where}: sign ${i} kind ${s.kind}`);
      colour(`sign ${i} board`, s.board);
      colour(`sign ${i} tube`, s.tube);
      s.lines.forEach((l) => line(`sign ${i}`, l));
    });
    if (r.awning) {
      sourced('awning', r.awning);
      colour('awning', r.awning.colour);
      colour('awning stripe', r.awning.stripe);
      if (r.awning.valance) line('valance', r.awning.valance);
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
  return { ...data, problems };
}

/** What a record changes about matching, for matchFrontages. */
export const matchOverrides = (records: Record<string, StorefrontRecord>): Record<string, FrontageOverride> =>
  Object.fromEntries(Object.entries(records).filter(([, r]) => r.match).map(([key, r]) => [key, r.match!]));

/** The in-game credit for the photographs the records were read from (share-alike licences ask for it). */
export function lookCredit(sources: Record<string, SourceRecord>): string {
  const byLicence = new Map<string, Set<string>>();
  for (const s of Object.values(sources)) {
    if (!s.author) continue;
    const list = byLicence.get(s.licence) ?? new Set<string>();
    list.add(s.author);
    byLicence.set(s.licence, list);
  }
  return [...byLicence].map(([licence, authors]) => ` · Storefront looks: photos by ${[...authors].join(', ')} (${licence})`).join('');
}

// ---------- the lettering atlas ----------
/** Slot height in texels; a slot is one line of one style. */
export const LETTER_SLOT_PX = 48;
/** At most 4096 on either side, like the blade atlas, so every WebGL2 device takes it. */
const LETTER_ATLAS_WIDTH = 4096;
/** The em box in a slot: cap height comes to about CAP_SHARE of the slot. */
const LETTER_EM = 0.62;
const CAP_SHARE = 0.45;
const LETTER_PAD = 5;
const FONT_FILES: Record<LetterStyle, string> = {
  sans: 'overpass/files/overpass-latin-800-normal.woff',
  serif: 'libre-baskerville/files/libre-baskerville-latin-700-normal.woff',
  slab: 'roboto-slab/files/roboto-slab-latin-700-normal.woff',
  script: 'pacifico/files/pacifico-latin-400-normal.woff',
  display: 'alfa-slab-one/files/alfa-slab-one-latin-400-normal.woff',
};

export interface LetterAtlas {
  width: number;
  height: number;
  /** Per `${style}|${text}`: pixel x, y (top) and width of its slot. */
  slots: Map<string, [x: number, y: number, w: number]>;
  bytes: Uint8Array;
  gzip: Uint8Array;
  summary: string;
}

const slotKey = (style: LetterStyle, text: string) => `${style}|${text}`;

export function buildLetterAtlas(lines: { style: LetterStyle; text: string }[]): LetterAtlas {
  const t0 = performance.now();
  const fonts = new Map<LetterStyle, Font>();
  const font = (style: LetterStyle) => {
    let f = fonts.get(style);
    if (!f) fonts.set(style, (f = new Font(readFileSync(new URL(`../../node_modules/@fontsource/${FONT_FILES[style]}`, import.meta.url)))));
    return f;
  };
  const unique = [...new Map(lines.map((l) => [slotKey(l.style, l.text), l])).values()];
  const layouts = unique.map((l) => {
    const f = font(l.style);
    const scale = (LETTER_SLOT_PX * LETTER_EM) / f.unitsPerEm;
    const layout: TextLayout = layoutText(f, l.text, l.style);
    // Never wider than the atlas: a very long name squeezes horizontally (drawn at its true aspect from the slot width).
    const width = layout.width * scale;
    return { ...l, f, scale, layout, w: Math.min(LETTER_ATLAS_WIDTH, Math.ceil(width + LETTER_PAD * 2)) };
  });
  const order = layouts.map((_, i) => i).sort((a, b) => layouts[b].w - layouts[a].w || (layouts[a].text < layouts[b].text ? -1 : 1));
  const rowFill: number[] = [];
  const place: [number, number][] = new Array(layouts.length);
  for (const i of order) {
    let row = rowFill.findIndex((used) => used + layouts[i].w <= LETTER_ATLAS_WIDTH);
    if (row < 0) { row = rowFill.length; rowFill.push(0); }
    place[i] = [rowFill[row], row * LETTER_SLOT_PX];
    rowFill[row] += layouts[i].w;
  }
  const width = LETTER_ATLAS_WIDTH;
  // 4096 rows at most (MAX_TEXTURE_SIZE); the facade attribute's 0.1-texel Uint16 packing would take 6,400.
  const height = Math.max(1, rowFill.length) * LETTER_SLOT_PX;
  if (height > 4096) throw new Error(`storefront atlas: ${height} rows overflow 4096`);
  const bytes = new Uint8Array(width * height);
  const slots = new Map<string, [number, number, number]>();
  layouts.forEach((l, i) => {
    const [px, py] = place[i];
    const raster = new Raster(l.w, LETTER_SLOT_PX);
    const textW = l.layout.width * l.scale;
    // Squeeze a line wider than the atlas into it.
    const squeeze = Math.min(1, (l.w - LETTER_PAD * 2) / textW);
    const baseline = LETTER_SLOT_PX / 2 + ((l.f.ascent - l.f.descent) / 2) * l.scale * 0.92;
    fillText(raster, l.f, { ...l.layout, xs: l.layout.xs.map((x) => x * squeeze) }, LETTER_PAD + (l.w - LETTER_PAD * 2 - textW * squeeze) / 2, baseline, l.scale);
    const cov = raster.coverage();
    for (let y = 0; y < LETTER_SLOT_PX; y++) {
      for (let x = 0; x < l.w; x++) bytes[(py + y) * width + px + x] = Math.round(255 * cov[y * l.w + x]);
    }
    slots.set(slotKey(l.style, l.text), [px, py, l.w]);
  });
  const gzip = gzipSync(bytes, { level: 9 });
  const summary = `storefront atlas: ${unique.length} lines in ${fonts.size} styles, ${width}x${height} R8, ` +
    `${(bytes.length / 1e6).toFixed(2)} MB raw / ${(gzip.length / 1e6).toFixed(3)} MB gzip in ${((performance.now() - t0) / 1000).toFixed(1)}s`;
  return { width, height, slots, bytes, gzip, summary };
}

// ---------- the parts ----------
const FALLBACK_BOARD = '#1e2427';
const FALLBACK_INK = '#f2eee2';
/** Window lettering sits on shop glass: the shader's dark glass, as sRGB. */
const GLASS_BG = '#2b333a';
const DEFAULT_HEAD = 3.3;
const WALL_LIFT = 0.04;

/** A sign's lettering lines as atlas entries; fallbacks letter the OSM name. */
export function letteringOf(frontages: Frontage[], records: Record<string, StorefrontRecord>): { style: LetterStyle; text: string }[] {
  const out: { style: LetterStyle; text: string }[] = [];
  for (const f of frontages) {
    const r = records[f.business.key];
    if (r?.signs?.length) for (const s of r.signs) out.push(...s.lines);
    else out.push({ style: 'sans', text: signName(f.business.name) });
    if (r?.awning?.valance) out.push(r.awning.valance);
  }
  return out;
}

/**
 * The name as a sign would carry it: no branch suffix ("Via Tribunali - Capitol Hill"), accents
 * folded ("Sadō" to "Sado") and only the Latin-1 the sign fonts carry.
 */
export const signName = (name: string) =>
  name.replace(/\s+[-–]\s+.*$/, '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e\u00a0-\u00ff\u2018-\u201d]/g, '').trim();

const colourOf = (hex: string) => new THREE.Color(hex);
/** sRGB 5:6:5 of a colour, as the facade seed carries a lettering quad's background. */
function rgb565(hex: string): number {
  const v = parseInt(hex.slice(1), 16);
  return (Math.round(((v >> 16) & 255) / 255 * 31) << 11) | (Math.round(((v >> 8) & 255) / 255 * 63) << 5) | Math.round((v & 255) / 255 * 31);
}

export interface HostInfo { top: number; /** sRGB hex of its drawn wall. */ wall: string; skip: boolean }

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

/** A local frame on one frontage: along-wall right `d`, outward `n`, sidewalk `g`. */
interface Frame { ax: number; az: number; dx: number; dz: number; nx: number; nz: number; g: number; t0: number; t1: number }

class Kit {
  quads = 0;
  constructor(readonly mesh: MeshData, private readonly atlas: LetterAtlas) {}

  private p(f: Frame, t: number, out: number, y: number): [number, number, number] {
    return [f.ax + f.dx * t + f.nx * out, y, f.az + f.dz * t + f.nz * out];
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

  /** An axis-aligned (to the frontage) box: along t0..t1, up y0..y1, out o0..o1; no back face. */
  box(f: Frame, t0: number, t1: number, y0: number, y1: number, o0: number, o1: number, colour: THREE.Color, kind = Facade.Plain + 16) {
    const m = this.mesh;
    const v = (t: number, y: number, o: number) => { const [x, , z] = this.p(f, t, o, 0); return m.vert(x, y, z, colour, 0, 0, 0, kind); };
    m.quad(v(t0, y0, o1), v(t1, y0, o1), v(t1, y1, o1), v(t0, y1, o1)); // front
    m.quad(v(t0, y1, o0), v(t0, y1, o1), v(t1, y1, o1), v(t1, y1, o0)); // top
    m.quad(v(t0, y0, o0), v(t1, y0, o0), v(t1, y0, o1), v(t0, y0, o1)); // bottom
    m.quad(v(t0, y0, o0), v(t0, y0, o1), v(t0, y1, o1), v(t0, y1, o0)); // left
    m.quad(v(t1, y0, o1), v(t1, y0, o0), v(t1, y1, o0), v(t1, y1, o1)); // right
    this.quads += 5;
  }

  /** Width (m) a line takes at cap height `size`. */
  lineWidth(l: { style: LetterStyle; text: string }, size: number): number {
    const slot = this.atlas.slots.get(slotKey(l.style, l.text))!;
    return (size / CAP_SHARE) * (slot[2] / LETTER_SLOT_PX);
  }

  /**
   * One lettered line: a quad centred at (cx, cy, cz) facing (fx, fz), its texels from the atlas.
   * `bg` is the colour behind the ink; flags: 1 ink glows (neon), 2 the face is lit from behind.
   */
  line(l: LetterLine, size: number, cx: number, cy: number, cz: number, fx: number, fz: number, bg: string, flags: number) {
    const [sx, sy, sw] = this.atlas.slots.get(slotKey(l.style, l.text))!;
    const h = size / CAP_SHARE;
    const w = h * (sw / LETTER_SLOT_PX);
    // Text runs to the right as seen by someone facing the quad: right = (fz, -fx).
    const rx = fz;
    const rz = -fx;
    const ink = colourOf(l.colour);
    const seed = rgb565(bg) / 1000;
    const kind = Facade.Lettering + 16 * flags;
    const m = this.mesh;
    const vert = (s: number, t: number, u: number, v: number) => m.vert(cx + rx * s, cy + t, cz + rz * s, ink, u, v, seed, kind);
    m.quad(vert(-w / 2, -h / 2, sx, sy + LETTER_SLOT_PX), vert(w / 2, -h / 2, sx + sw, sy + LETTER_SLOT_PX), vert(w / 2, h / 2, sx + sw, sy), vert(-w / 2, h / 2, sx, sy));
    this.quads++;
  }
}

/** Cap heights of a sign's lines, scaled down together so the widest fits `maxWidth`. */
function fitLines(kit: Kit, lines: LetterLine[], maxWidth: number, fallbackSize: number): number[] {
  const sizes = lines.map((l) => l.size ?? fallbackSize);
  const widest = Math.max(...lines.map((l, i) => kit.lineWidth(l, sizes[i])));
  const k = widest > maxWidth ? maxWidth / widest : 1;
  return sizes.map((s) => s * k);
}

/**
 * Draw every frontage's parts into `mesh` (visual only: the taxi drives under awnings and blades).
 * `hosts` gives each host outline's roof height and whether it stands over a passage.
 */
export function drawStorefronts(
  mesh: MeshData,
  frontages: Frontage[],
  records: Record<string, StorefrontRecord>,
  atlas: LetterAtlas,
  terrain: Float32Array,
  hosts: Map<number, HostInfo>,
): { drawn: number; recorded: number; quads: number } {
  const kit = new Kit(mesh, atlas);
  let drawn = 0;
  let recorded = 0;
  mesh.visualOnly(() => {
    for (const fr of frontages) {
      const host = hosts.get(fr.run.host);
      if (!host || host.skip) continue;
      const { run } = fr;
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
      if (host.top - g < 3) continue;
      const f: Frame = { ax: run.ax, az: run.az, dx: run.dx, dz: run.dz, nx, nz, g, t0: fr.t0, t1: fr.t1 };
      const r = records[fr.business.key];
      drawFrontage(kit, f, fr, r, host.top - g, host.wall);
      drawn++;
      if (r) recorded++;
    }
  });
  return { drawn, recorded, quads: kit.quads };
}

function drawFrontage(kit: Kit, f: Frame, fr: Frontage, r: StorefrontRecord | undefined, wallHeight: number, hostWall: string) {
  const share = f.t1 - f.t0;
  const at = (x: number) => f.t0 + share * x;
  const sf = r?.storefront;
  const head = Math.min(sf?.head ?? DEFAULT_HEAD, wallHeight - 1.2);
  const g = f.g;
  if (fr.secondary) {
    // A basement or upstairs door: a plaque beside it.
    const lines = r?.signs?.[0]?.lines ?? [{ text: signName(fr.business.name), style: 'sans' as const, colour: FALLBACK_INK }];
    const board = r?.signs?.[0]?.board ?? FALLBACK_BOARD;
    const sizes = fitLines(kit, lines, Math.max(0.6, share - 0.3), 0.13);
    const h = sizes.reduce((s, x) => s + x * 1.6, 0.16);
    const w = Math.max(...lines.map((l, i) => kit.lineWidth(l, sizes[i]))) + 0.2;
    const t = (f.t0 + f.t1) / 2;
    kit.box(f, t - w / 2, t + w / 2, g + 2.3, g + 2.3 + h, WALL_LIFT, 0.09, colourOf(board));
    let y = g + 2.3 + h - 0.08;
    lines.forEach((l, i) => {
      y -= sizes[i] * 0.8;
      const [cx, , cz] = [f.ax + f.dx * t + f.nx * 0.1, 0, f.az + f.dz * t + f.nz * 0.1];
      kit.line(l, sizes[i], cx, y, cz, f.nx, f.nz, board, l.neon ? 1 : 0);
      y -= sizes[i] * 0.8;
    });
    return;
  }

  // Shopfront: surround, bulkhead, glass.
  if (sf) {
    // The surround runs up through the sign band, and behind any lettering painted on it.
    const lettered = (r?.signs ?? []).filter((s) => s.kind === 'channel').map((s) => (s.y ?? head + 0.12) + (s.height ?? s.lines.reduce((a, l) => a + (l.size ?? 0.34) * 1.55, 0)) + 0.25);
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

  // Signs: the record's, or the name on a dark fascia board.
  const signs: SignRecord[] = r?.signs?.length
    ? r.signs
    : [{ kind: 'fascia', lines: [{ text: signName(fr.business.name), style: 'sans', colour: FALLBACK_INK, size: 0.3 }], board: FALLBACK_BOARD, src: 'osm', date: '' }];
  // Channel letters and wall paint stand on the surround if there is one, else on the building's own wall.
  for (const s of signs) drawSign(kit, f, s, at(s.at ?? 0.5), head, wallHeight, share, sf?.surround ?? hostWall);

  if (r?.awning && r.awning.type !== 'none') drawAwning(kit, f, r.awning, at(r.awning.from ?? 0.04), at(r.awning.to ?? 0.96), head);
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

function drawSign(kit: Kit, f: Frame, s: SignRecord, t: number, head: number, wallHeight: number, share: number, wallBg: string) {
  const g = f.g;
  const board = s.board ?? FALLBACK_BOARD;
  const flags = (s.lit ? 2 : 0);
  if (s.kind === 'blade') {
    // Projecting from the wall, lettered on both faces; never lower than a box truck.
    const maxW = s.width ?? 1.6;
    const sizes = fitLines(kit, s.lines, maxW - 0.2, 0.32);
    const textH = sizes.reduce((a, x) => a + x * 1.55, 0);
    const width = s.width ?? Math.max(...s.lines.map((l, i) => kit.lineWidth(l, sizes[i]))) + 0.3;
    const height = s.height ?? textH + 0.3;
    const y0 = g + Math.max(3.0, Math.min(s.y ?? head + 0.2, wallHeight - height - 0.3));
    const o0 = 0.3;
    const o1 = o0 + width;
    // The board in the wall's own frame: its faces look along ±d.
    kit.box(f, t - 0.06, t + 0.06, y0, y0 + height, o0, o1, colourOf(board));
    kit.box(f, t - 0.025, t + 0.025, y0 + height - 0.1, y0 + height - 0.05, 0.02, o0, colourOf('#2b2b2b'));
    const oc = (o0 + o1) / 2;
    for (const side of [1, -1]) {
      const cx = f.ax + f.dx * (t + side * 0.075) + f.nx * oc;
      const cz = f.az + f.dz * (t + side * 0.075) + f.nz * oc;
      let y = y0 + height / 2 + textH / 2;
      s.lines.forEach((l, i) => {
        y -= sizes[i] * 0.775;
        kit.line(l, sizes[i], cx, y, cz, f.dx * side, f.dz * side, board, flags | (l.neon ? 1 : 0));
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
    return;
  }
  // Signs flat on the wall.
  const window = s.kind === 'window';
  const flat = s.kind === 'channel' || window;
  const maxW = Math.min(s.width ?? share - 0.4, share - 0.2);
  const sizes = fitLines(kit, s.lines, maxW - (flat ? 0 : 0.3), window ? 0.16 : 0.34);
  const textH = sizes.reduce((a, x) => a + x * 1.55, 0);
  const width = s.width ?? Math.min(share - 0.2, Math.max(...s.lines.map((l, i) => kit.lineWidth(l, sizes[i]))) + (flat ? 0 : 0.4));
  const height = s.height ?? textH + (flat ? 0 : 0.25);
  // A sign may stand up past a low building's parapet, as Big Mario's box does.
  const y0 = g + Math.min(s.y ?? (window ? head - height - 0.3 : head + 0.12), wallHeight + 0.8 - height);
  const half = width / 2;
  const tc = THREE.MathUtils.clamp(t, f.t0 + half + 0.05, f.t1 - half - 0.05);
  let face = 0.1;
  if (!flat) {
    const depth = s.kind === 'box' || s.kind === 'marquee' ? 0.25 : 0.08;
    kit.box(f, tc - half, tc + half, y0, y0 + height, WALL_LIFT, WALL_LIFT + depth, colourOf(board));
    face = WALL_LIFT + depth + 0.03;
  } else if (window) {
    face = 0.12;
    // A painted window panel behind the lettering (Linda's disc), when the record sizes one.
    if (s.board && s.width) kit.panel(f, tc - half, tc + half, y0, y0 + height, face - 0.015, colourOf(s.board), Facade.Plain + 16);
  }
  const bg = window && !s.board ? GLASS_BG : s.kind === 'channel' ? wallBg : board;
  const cx = f.ax + f.dx * tc + f.nx * face;
  const cz = f.az + f.dz * tc + f.nz * face;
  let y = y0 + height / 2 + textH / 2;
  s.lines.forEach((l, i) => {
    y -= sizes[i] * 0.775;
    kit.line(l, sizes[i], cx, y, cz, f.nx, f.nz, bg, flags | (l.neon ? 1 : 0));
    y -= sizes[i] * 0.775;
  });
  if (s.tube) {
    const tube = colourOf(s.tube);
    kit.panel(f, tc - half + 0.05, tc + half - 0.05, y0 + 0.05, y0 + 0.09, face + 0.01, tube, Facade.Neon);
    kit.panel(f, tc - half + 0.05, tc + half - 0.05, y0 + height - 0.09, y0 + height - 0.05, face + 0.01, tube, Facade.Neon);
  }
}

const AWNING_DEPTH = 1.4;

function drawAwning(kit: Kit, f: Frame, a: AwningRecord, t0: number, t1: number, head: number) {
  const g = f.g;
  const colour = colourOf(a.colour ?? '#6b2a2a');
  const retract = a.type === 'retractable';
  const drop = retract ? 0.45 : 0.6;
  const valH = retract ? 0.28 : 0.4;
  const yIn = g + Math.max(head + 0.15, 3.0 + drop);
  const yOut = yIn - drop;
  const stripes = a.stripe ? Math.max(1, Math.round((t1 - t0) / 0.32)) : 1;
  const stripe = a.stripe ? colourOf(a.stripe) : colour;
  const m = kit.mesh;
  const kind = Facade.Plain + 16;
  const at = (t: number, o: number, y: number, c: THREE.Color) => m.vert(f.ax + f.dx * t + f.nx * o, y, f.az + f.dz * t + f.nz * o, c, 0, 0, 0, kind);
  for (let i = 0; i < stripes; i++) {
    const s0 = t0 + ((t1 - t0) * i) / stripes;
    const s1 = t0 + ((t1 - t0) * (i + 1)) / stripes;
    const c = i % 2 ? stripe : colour;
    m.quad(at(s0, 0.05, yIn, c), at(s1, 0.05, yIn, c), at(s1, AWNING_DEPTH, yOut, c), at(s0, AWNING_DEPTH, yOut, c));
    const v = c.clone().multiplyScalar(0.85);
    m.quad(at(s0, AWNING_DEPTH, yOut - valH, v), at(s1, AWNING_DEPTH, yOut - valH, v), at(s1, AWNING_DEPTH, yOut, v), at(s0, AWNING_DEPTH, yOut, v));
    kit.quads += 2;
  }
  if (!retract) {
    // A fixed awning's cheeks close its ends.
    for (const t of [t0, t1]) {
      m.quad(at(t, 0.05, yIn, colour), at(t, AWNING_DEPTH, yOut, colour), at(t, AWNING_DEPTH, yOut - valH, colour), at(t, 0.05, yOut - valH, colour));
      kit.quads++;
    }
  }
  if (a.valance) {
    const size = Math.min(valH * 0.55, a.valance.size ?? valH * 0.55);
    const sizes = fitLines(kit, [a.valance], t1 - t0 - 0.2, size);
    const tc = (t0 + t1) / 2;
    kit.line(a.valance, sizes[0], f.ax + f.dx * tc + f.nx * (AWNING_DEPTH + 0.03), yOut - valH / 2, f.az + f.dz * tc + f.nz * (AWNING_DEPTH + 0.03), f.nx, f.nz, a.stripe ? '#808080' : (a.colour ?? '#6b2a2a'), 0);
  }
}
