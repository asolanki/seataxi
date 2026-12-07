/**
 * Shop-sign lettering as signed distance fields. Every sign font's glyphs are rendered once into
 * one constant atlas (public/map/glyphs.bin), so lettering stays crisp at any size and a sign
 * costs its tile a glyph index and an advance per letter (storefrontkit.ts writes the runs,
 * src/lettering.ts turns them into quads). Traced signs (a record's `art`) use the same field,
 * rendered per sign into each tile's art page.
 *
 * Field: per texel centre the distance to the outline, 128 on it, 127 / SDF_SPREAD per pixel more
 * inside, less outside, clamped, in steps of FIELD_STEP (a fifth of a pixel: sharper than any
 * screen needs, and it takes a third off the gzip). Outlines are TrueType quadratics (or traced
 * paths) flattened to lines; inside is non-zero winding.
 */
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { stamped } from './binpack.ts';
import { fillText, Font, type OutlineSink } from './signatlas.ts';

export type LetterStyle = 'sans' | 'serif' | 'slab' | 'script' | 'display';
export const LETTER_STYLES: LetterStyle[] = ['sans', 'serif', 'slab', 'script', 'display'];
const FONT_FILES: Record<LetterStyle, string> = {
  sans: 'overpass/files/overpass-latin-800-normal.woff',
  serif: 'libre-baskerville/files/libre-baskerville-latin-700-normal.woff',
  slab: 'roboto-slab/files/roboto-slab-latin-700-normal.woff',
  script: 'pacifico/files/pacifico-latin-400-normal.woff',
  display: 'alfa-slab-one/files/alfa-slab-one-latin-400-normal.woff',
};

/** Atlas pixels per em. */
export const GLYPH_EM_PX = 32;
/** The field's reach either side of an outline, px (glyph atlas and art pages alike). */
export const SDF_SPREAD = 3;
/** Field levels are multiples of this either side of 128 (the outline). */
const FIELD_STEP = 8;
/** Every character a sign may carry; anything else folds to its unaccented letter or drops out. */
export const GLYPH_CHARS =
  ' !"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~·‘’“”–—•°éèáóúíñüöçÉ';
/** Advances ride in the tiles in 1/ADVANCE_UNITS em. */
export const ADVANCE_UNITS = 128;
const ATLAS_WIDTH = 1024;
/** Texels kept empty at the atlas corner: sign boards sample there for no ink. */
export const BLANK_TEXEL = 1;

/** Closed contours as line segments in pixels; fillText's quadratics flattened to 0.05 px. */
export class Segments implements OutlineSink {
  readonly xy: number[] = [];

  line(x0: number, y0: number, x1: number, y1: number) {
    if (x0 !== x1 || y0 !== y1) this.xy.push(x0, y0, x1, y1);
  }

  quad(x0: number, y0: number, cx: number, cy: number, x1: number, y1: number) {
    const n = Math.max(1, Math.ceil(Math.sqrt(5 * Math.hypot(x0 - 2 * cx + x1, y0 - 2 * cy + y1))));
    let px = x0;
    let py = y0;
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const u = 1 - t;
      const qx = u * u * x0 + 2 * u * t * cx + t * t * x1;
      const qy = u * u * y0 + 2 * u * t * cy + t * t * y1;
      this.line(px, py, qx, qy);
      px = qx;
      py = qy;
    }
  }
}

/**
 * The field of `segs` (closed contours, px, y down) over a w x h grid of texel centres. Only
 * segments within SDF_SPREAD of a texel can set it, so they are bucketed by SDF_SPREAD cells.
 */
export function signedField(segs: number[], w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h);
  const cell = SDF_SPREAD;
  const bw = Math.ceil(w / cell);
  const bh = Math.ceil(h / cell);
  const buckets: number[][] = Array.from({ length: bw * bh }, () => []);
  for (let s = 0; s < segs.length; s += 4) {
    const c0 = Math.max(0, Math.floor((Math.min(segs[s], segs[s + 2]) - SDF_SPREAD) / cell));
    const c1 = Math.min(bw - 1, Math.floor((Math.max(segs[s], segs[s + 2]) + SDF_SPREAD) / cell));
    const r0 = Math.max(0, Math.floor((Math.min(segs[s + 1], segs[s + 3]) - SDF_SPREAD) / cell));
    const r1 = Math.min(bh - 1, Math.floor((Math.max(segs[s + 1], segs[s + 3]) + SDF_SPREAD) / cell));
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) buckets[r * bw + c].push(s);
  }
  const xs: number[] = [];
  const dirs: number[] = [];
  const order: number[] = [];
  for (let y = 0; y < h; y++) {
    const cy = y + 0.5;
    xs.length = 0;
    dirs.length = 0;
    for (let s = 0; s < segs.length; s += 4) {
      const y0 = segs[s + 1];
      const y1 = segs[s + 3];
      if ((y0 <= cy) === (y1 <= cy)) continue;
      xs.push(segs[s] + ((cy - y0) / (y1 - y0)) * (segs[s + 2] - segs[s]));
      dirs.push(y1 > y0 ? 1 : -1);
    }
    order.length = 0;
    for (let i = 0; i < xs.length; i++) order.push(i);
    order.sort((a, b) => xs[a] - xs[b]);
    let wind = 0;
    let k = 0;
    for (let x = 0; x < w; x++) {
      const cx = x + 0.5;
      while (k < order.length && xs[order[k]] < cx) wind += dirs[order[k++]];
      let best = SDF_SPREAD * SDF_SPREAD;
      for (const s of buckets[Math.floor(y / cell) * bw + Math.floor(x / cell)]) {
        const ax = segs[s];
        const ay = segs[s + 1];
        const dx = segs[s + 2] - ax;
        const dy = segs[s + 3] - ay;
        const t = Math.max(0, Math.min(1, ((cx - ax) * dx + (cy - ay) * dy) / (dx * dx + dy * dy)));
        const ex = ax + dx * t - cx;
        const ey = ay + dy * t - cy;
        const d2 = ex * ex + ey * ey;
        if (d2 < best) best = d2;
      }
      const d = Math.sqrt(best) * (wind !== 0 ? 1 : -1);
      out[y * w + x] = Math.max(0, Math.min(255, 128 + Math.round((d * 127) / SDF_SPREAD / FIELD_STEP) * FIELD_STEP));
    }
  }
  return out;
}

/** Fields packed into rows of one atlas (tallest first), `x0` texels left clear on the first row. */
export function packFields(fields: { w: number; h: number }[], width: number, x0 = 0): { place: [number, number][]; height: number } {
  const order = fields.map((_, i) => i).sort((a, b) => fields[b].h - fields[a].h || fields[b].w - fields[a].w);
  const place: [number, number][] = new Array(fields.length);
  let x = x0;
  let y = 0;
  let rowH = 0;
  for (const i of order) {
    const f = fields[i];
    if (f.w > width) throw new Error(`glyph atlas: a ${f.w} px field is wider than the ${width} px atlas`);
    if (x + f.w > width) {
      x = 0;
      y += rowH + 1;
      rowH = 0;
    }
    place[i] = [x, y];
    x += f.w + 1;
    rowH = Math.max(rowH, f.h);
  }
  return { place, height: Math.ceil((y + rowH + 1) / 4) * 4 };
}

/** One line of a sign laid out for the tiles: atlas character indices and advances (1/ADVANCE_UNITS em). */
export interface GlyphRun { glyphs: number[]; advances: number[]; /** Em, the advances' sum. */ width: number }

/** What the runtime needs to place glyph quads (map.json `glyphs`). */
export interface GlyphAtlasMeta {
  width: number;
  height: number;
  /** Atlas pixels per em, and the field's spread (px). */
  em: number;
  spread: number;
  chars: string;
  /** Per style: cap height (em), and per character x, y, w, h of its field and its left (bx) and top (by) from pen and baseline, texels. */
  styles: Record<LetterStyle, { cap: number; boxes: number[] }>;
}

export interface GlyphAtlas {
  meta: GlyphAtlasMeta;
  /** The field (public/map/glyphs.bin) and its gzip. */
  bytes: Uint8Array;
  gzip: Uint8Array;
  /** Cap height of a style, em. */
  cap(style: LetterStyle): number;
  layout(style: LetterStyle, text: string): GlyphRun;
  summary: string;
}

/** A line folded to what the atlas carries: accents dropped where the atlas lacks them, anything else removed. */
export function foldText(text: string): string {
  return [...text].map((ch) => (GLYPH_CHARS.includes(ch) ? ch : ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '')))
    .filter((ch) => GLYPH_CHARS.includes(ch)).join('');
}

export function buildGlyphAtlas(): GlyphAtlas {
  const t0 = performance.now();
  const chars = [...GLYPH_CHARS];
  const fonts = new Map<LetterStyle, Font>();
  const fields: { style: LetterStyle; ch: number; w: number; h: number; bx: number; by: number; field: Uint8Array }[] = [];
  const caps = new Map<LetterStyle, number>();
  for (const style of LETTER_STYLES) {
    const font = new Font(readFileSync(new URL(`../../node_modules/@fontsource/${FONT_FILES[style]}`, import.meta.url)));
    fonts.set(style, font);
    const scale = GLYPH_EM_PX / font.unitsPerEm;
    chars.forEach((ch, i) => {
      const glyph = font.glyph(ch.codePointAt(0)!);
      const segs = new Segments();
      if (glyph) fillText(segs, font, { text: ch, glyphs: [glyph], xs: [0], width: 0 }, 0, 0, scale);
      if (!segs.xy.length) {
        if (glyph === 0 && ch !== ' ') console.warn(`glyph atlas: ${style} has no ${JSON.stringify(ch)}`);
        fields.push({ style, ch: i, w: 0, h: 0, bx: 0, by: 0, field: new Uint8Array(0) });
        return;
      }
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let k = 0; k < segs.xy.length; k += 2) {
        minX = Math.min(minX, segs.xy[k]);
        maxX = Math.max(maxX, segs.xy[k]);
        minY = Math.min(minY, segs.xy[k + 1]);
        maxY = Math.max(maxY, segs.xy[k + 1]);
      }
      const x0 = Math.floor(minX - SDF_SPREAD);
      const y0 = Math.floor(minY - SDF_SPREAD);
      const w = Math.ceil(maxX + SDF_SPREAD) - x0;
      const h = Math.ceil(maxY + SDF_SPREAD) - y0;
      const local = segs.xy.map((v, k) => v - (k % 2 ? y0 : x0));
      fields.push({ style, ch: i, w, h, bx: x0, by: -y0, field: signedField(local, w, h) });
      if (ch === 'H') caps.set(style, -minY / GLYPH_EM_PX);
    });
  }
  const margin = BLANK_TEXEL * 3;
  const { place, height } = packFields(fields, ATLAS_WIDTH, margin);
  const bytes = new Uint8Array(ATLAS_WIDTH * height);
  const styles = Object.fromEntries(LETTER_STYLES.map((s) => [s, { cap: +(caps.get(s) ?? 0.7).toFixed(4), boxes: new Array<number>(chars.length * 6).fill(0) }])) as GlyphAtlasMeta['styles'];
  fields.forEach((f, i) => {
    const [px, py] = place[i];
    for (let y = 0; y < f.h; y++) bytes.set(f.field.subarray(y * f.w, (y + 1) * f.w), (py + y) * ATLAS_WIDTH + px);
    styles[f.style].boxes.splice(f.ch * 6, 6, px, py, f.w, f.h, f.bx, f.by);
  });
  const file = stamped(bytes);
  const gzip = gzipSync(file, { level: 9 });
  const layout = (style: LetterStyle, text: string): GlyphRun => {
    const font = fonts.get(style)!;
    const folded = [...foldText(text)];
    const ids = folded.map((ch) => font.glyph(ch.codePointAt(0)!));
    const advances = ids.map((g, i) => Math.round(((font.advance(g) + (i + 1 < ids.length ? font.kern(g, ids[i + 1]) : 0)) / font.unitsPerEm) * ADVANCE_UNITS));
    return { glyphs: folded.map((ch) => chars.indexOf(ch)), advances, width: advances.reduce((a, b) => a + b, 0) / ADVANCE_UNITS };
  };
  return {
    meta: { width: ATLAS_WIDTH, height, em: GLYPH_EM_PX, spread: SDF_SPREAD, chars: GLYPH_CHARS, styles },
    bytes: file,
    gzip,
    cap: (style) => styles[style].cap,
    layout,
    summary: `glyph atlas: ${chars.length} characters x ${LETTER_STYLES.length} styles at ${GLYPH_EM_PX} px/em, ${ATLAS_WIDTH}x${height} R8 SDF, ` +
      `${(gzip.length / 1024).toFixed(0)} KB gzip in ${((performance.now() - t0) / 1000).toFixed(1)}s`,
  };
}
