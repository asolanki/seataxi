/**
 * The street-name blade atlas (public/map/signs.bin): every distinct blade, rasterised once here
 * instead of on a 2048x8192 canvas in every player's browser. One byte per texel: 0 is the
 * blade's green, 255 its white (border and lettering), in between is antialiased coverage; the
 * runtime's shader turns it into colour (src/signs.ts). The lettering is Overpass Bold (the
 * Highway Gothic revival the HUD's street sign uses, from node_modules/@fontsource), so the
 * blades no longer depend on which fonts the player's OS has installed.
 *
 * Text is laid out the way canvas `fillText` does it (advance widths plus GPOS pair kerning,
 * centred, `textBaseline = 'middle'` on the hhea ascent/descent) and filled with exact area
 * coverage: TrueType quadratics flattened to lines, then a signed-area accumulation rasteriser
 * (the font-rs method) with non-zero winding, so overlapping contours stay solid.
 *
 * Format: `width * height` bytes, row 0 at the top. The slot table (pixel x, y, width per text)
 * rides in map.json as `signAtlas`; every slot is SLOT_PX tall.
 */
import { readFileSync } from 'node:fs';
import { gzipSync, inflateSync } from 'node:zlib';
import { stamped } from './binpack.ts';

/** Blade height in texels (src/signs.ts maps it to the blade's 0.3 m). */
export const SIGN_SLOT_PX = 64;
/** At most 4096 on either side, so every WebGL2 device (MAX_TEXTURE_SIZE >= 4096 in practice) takes it. */
const ATLAS_WIDTH = 4096;
const FONT_FILE = new URL('../../node_modules/@fontsource/overpass/files/overpass-latin-700-normal.woff', import.meta.url);
const FONT_PX = Math.round(SIGN_SLOT_PX * 0.62);
/** Green margin either side of the lettering. */
const PAD = SIGN_SLOT_PX * 0.35;
/** The white border: a 3 px line centred 5.5 px inside the blade edge (the old canvas `strokeRect`). */
const BORDER_INSET = 4;
const BORDER_WIDTH = 3;

export interface SignAtlas {
  width: number;
  height: number;
  slot: number;
  /** Per blade text: pixel x, y (top) and width of its slot. */
  slots: Record<string, [x: number, y: number, w: number]>;
}

/** The sfnt tables of a WOFF 1.0 file (zlib per table). */
function woffTables(file: Uint8Array): Map<string, DataView> {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (view.getUint32(0) !== 0x774f4646) throw new Error('signatlas: not a WOFF 1.0 font');
  const tables = new Map<string, DataView>();
  for (let i = 0; i < view.getUint16(12); i++) {
    const at = 44 + i * 20;
    const tag = String.fromCharCode(...file.subarray(at, at + 4));
    const offset = view.getUint32(at + 4);
    const compressed = view.getUint32(at + 8);
    const length = view.getUint32(at + 12);
    const bytes = file.subarray(offset, offset + compressed);
    const raw = compressed < length ? new Uint8Array(inflateSync(bytes)) : bytes;
    tables.set(tag, new DataView(raw.buffer, raw.byteOffset, raw.byteLength));
  }
  return tables;
}

type Point = [x: number, y: number];

/** A TrueType font reduced to what blade lettering needs: cmap, metrics, outlines, pair kerning. */
export class Font {
  readonly unitsPerEm: number;
  readonly ascent: number;
  readonly descent: number;
  private readonly glyf: DataView;
  private readonly loca: number[];
  private readonly advances: number[];
  private readonly cmap = new Map<number, number>();
  private readonly kerning = new Map<number, number>();
  private readonly glyphCount: number;

  constructor(file: Uint8Array) {
    const t = woffTables(file);
    const need = (tag: string) => {
      const table = t.get(tag);
      if (!table) throw new Error(`signatlas: font has no ${tag} table`);
      return table;
    };
    const head = need('head');
    const hhea = need('hhea');
    this.unitsPerEm = head.getUint16(18);
    this.ascent = hhea.getInt16(4);
    this.descent = -hhea.getInt16(6);
    this.glyphCount = need('maxp').getUint16(4);
    this.glyf = need('glyf');
    const loca = need('loca');
    const longLoca = head.getInt16(50) === 1;
    this.loca = [];
    for (let i = 0; i <= this.glyphCount; i++) this.loca.push(longLoca ? loca.getUint32(i * 4) : loca.getUint16(i * 2) * 2);
    const hmtx = need('hmtx');
    const metrics = hhea.getUint16(34);
    this.advances = [];
    for (let i = 0; i < this.glyphCount; i++) this.advances.push(hmtx.getUint16(Math.min(i, metrics - 1) * 4));
    this.readCmap(need('cmap'));
    const gpos = t.get('GPOS');
    if (gpos) this.readKerning(gpos);
  }

  glyph(code: number): number {
    return this.cmap.get(code) ?? 0;
  }

  advance(glyph: number): number {
    return this.advances[glyph];
  }

  kern(left: number, right: number): number {
    return this.kerning.get(left * 65536 + right) ?? 0;
  }

  /** Closed contours of on-curve/control points in font units, y up; composites flattened. */
  outline(glyph: number, out: { pts: Point[]; on: boolean[] }[] = [], m = [1, 0, 0, 1, 0, 0]): { pts: Point[]; on: boolean[] }[] {
    const start = this.loca[glyph];
    if (this.loca[glyph + 1] === start) return out;
    const g = this.glyf;
    const contours = g.getInt16(start);
    if (contours < 0) {
      let at = start + 10;
      for (;;) {
        const flags = g.getUint16(at);
        const component = g.getUint16(at + 2);
        at += 4;
        let dx: number;
        let dy: number;
        if (flags & 1) { dx = g.getInt16(at); dy = g.getInt16(at + 2); at += 4; } else { dx = g.getInt8(at); dy = g.getInt8(at + 1); at += 2; }
        if (!(flags & 2)) throw new Error('signatlas: point-matched composite glyphs are not supported');
        let [a, b, c, d] = [1, 0, 0, 1];
        const f2dot14 = (o: number) => g.getInt16(o) / 16384;
        if (flags & 8) { a = d = f2dot14(at); at += 2; } else if (flags & 0x40) { a = f2dot14(at); d = f2dot14(at + 2); at += 4; } else if (flags & 0x80) { a = f2dot14(at); b = f2dot14(at + 2); c = f2dot14(at + 4); d = f2dot14(at + 6); at += 8; }
        // Compose: point -> component transform -> parent transform.
        const cm = [
          m[0] * a + m[2] * b, m[1] * a + m[3] * b,
          m[0] * c + m[2] * d, m[1] * c + m[3] * d,
          m[0] * dx + m[2] * dy + m[4], m[1] * dx + m[3] * dy + m[5],
        ];
        this.outline(component, out, cm);
        if (!(flags & 0x20)) break;
      }
      return out;
    }
    const ends: number[] = [];
    for (let i = 0; i < contours; i++) ends.push(g.getUint16(start + 10 + i * 2));
    const count = contours ? ends[contours - 1] + 1 : 0;
    let at = start + 10 + contours * 2;
    at += 2 + g.getUint16(at);
    const flags: number[] = [];
    while (flags.length < count) {
      const f = g.getUint8(at++);
      flags.push(f);
      if (f & 8) for (let r = g.getUint8(at++); r > 0; r--) flags.push(f);
    }
    const coords = (short: number, same: number): number[] => {
      const v: number[] = [];
      let value = 0;
      for (const f of flags) {
        if (f & short) { const delta = g.getUint8(at++); value += f & same ? delta : -delta; } else if (!(f & same)) { value += g.getInt16(at); at += 2; }
        v.push(value);
      }
      return v;
    };
    const xs = coords(2, 16);
    const ys = coords(4, 32);
    let first = 0;
    for (const end of ends) {
      const pts: Point[] = [];
      const on: boolean[] = [];
      for (let i = first; i <= end; i++) {
        pts.push([m[0] * xs[i] + m[2] * ys[i] + m[4], m[1] * xs[i] + m[3] * ys[i] + m[5]]);
        on.push((flags[i] & 1) === 1);
      }
      out.push({ pts, on });
      first = end + 1;
    }
    return out;
  }

  private readCmap(cmap: DataView) {
    for (let i = 0; i < cmap.getUint16(2); i++) {
      const platform = cmap.getUint16(4 + i * 8);
      const encoding = cmap.getUint16(6 + i * 8);
      const offset = cmap.getUint32(8 + i * 8);
      if (!((platform === 3 && encoding === 1) || platform === 0) || cmap.getUint16(offset) !== 4) continue;
      const segs = cmap.getUint16(offset + 6) / 2;
      const ends = offset + 14;
      const starts = ends + segs * 2 + 2;
      const deltas = starts + segs * 2;
      const ranges = deltas + segs * 2;
      for (let s = 0; s < segs; s++) {
        const end = cmap.getUint16(ends + s * 2);
        const delta = cmap.getInt16(deltas + s * 2);
        const range = cmap.getUint16(ranges + s * 2);
        for (let code = cmap.getUint16(starts + s * 2); code <= end && code !== 0xffff; code++) {
          let glyph: number;
          if (range === 0) glyph = (code + delta) & 0xffff;
          else {
            const at = ranges + s * 2 + range + (code - cmap.getUint16(starts + s * 2)) * 2;
            glyph = cmap.getUint16(at);
            if (glyph) glyph = (glyph + delta) & 0xffff;
          }
          if (glyph) this.cmap.set(code, glyph);
        }
      }
      return;
    }
    throw new Error('signatlas: font has no Unicode BMP cmap');
  }

  /** The `kern` feature's pair adjustments (GPOS lookup type 2, directly or through type 9). */
  private readKerning(gpos: DataView) {
    const features = gpos.getUint16(6);
    const lookups = gpos.getUint16(8);
    const lookupIds = new Set<number>();
    for (let i = 0; i < gpos.getUint16(features); i++) {
      const rec = features + 2 + i * 6;
      if (String.fromCharCode(gpos.getUint8(rec), gpos.getUint8(rec + 1), gpos.getUint8(rec + 2), gpos.getUint8(rec + 3)) !== 'kern') continue;
      const feature = features + gpos.getUint16(rec + 4);
      for (let k = 0; k < gpos.getUint16(feature + 2); k++) lookupIds.add(gpos.getUint16(feature + 4 + k * 2));
    }
    const coverage = (at: number): number[] => {
      const glyphs: number[] = [];
      if (gpos.getUint16(at) === 1) for (let i = 0; i < gpos.getUint16(at + 2); i++) glyphs.push(gpos.getUint16(at + 4 + i * 2));
      else for (let i = 0; i < gpos.getUint16(at + 2); i++) {
        const r = at + 4 + i * 6;
        for (let g = gpos.getUint16(r); g <= gpos.getUint16(r + 2); g++) glyphs.push(g);
      }
      return glyphs;
    };
    const classDef = (at: number): Map<number, number> => {
      const classes = new Map<number, number>();
      if (gpos.getUint16(at) === 1) {
        const first = gpos.getUint16(at + 2);
        for (let i = 0; i < gpos.getUint16(at + 4); i++) classes.set(first + i, gpos.getUint16(at + 6 + i * 2));
      } else for (let i = 0; i < gpos.getUint16(at + 2); i++) {
        const r = at + 4 + i * 6;
        for (let g = gpos.getUint16(r); g <= gpos.getUint16(r + 2); g++) classes.set(g, gpos.getUint16(r + 4));
      }
      return classes;
    };
    const size = (format: number) => {
      let n = 0;
      for (let f = format; f; f >>= 1) n += f & 1;
      return n * 2;
    };
    /** First value record's XAdvance (the only field canvas text uses for horizontal kerning). */
    const xAdvance = (at: number, format: number) => {
      if (!(format & 4)) return 0;
      return gpos.getInt16(at + (format & 1 ? 2 : 0) + (format & 2 ? 2 : 0));
    };
    const pairPos = (at: number) => {
      const format = gpos.getUint16(at);
      const firsts = coverage(at + gpos.getUint16(at + 2));
      const f1 = gpos.getUint16(at + 4);
      const f2 = gpos.getUint16(at + 6);
      const record = size(f1) + size(f2);
      const add = (left: number, right: number, value: number) => {
        // Earlier subtables win, as in OpenType lookup order.
        const key = left * 65536 + right;
        if (value && !this.kerning.has(key)) this.kerning.set(key, value);
      };
      if (format === 1) {
        firsts.forEach((left, i) => {
          const set = at + gpos.getUint16(at + 10 + i * 2);
          for (let p = 0; p < gpos.getUint16(set); p++) {
            const rec = set + 2 + p * (2 + record);
            add(left, gpos.getUint16(rec), xAdvance(rec + 2, f1));
          }
        });
      } else if (format === 2) {
        const c1 = classDef(at + gpos.getUint16(at + 8));
        const c2 = classDef(at + gpos.getUint16(at + 10));
        const class2Count = gpos.getUint16(at + 14);
        const byClass2 = new Map<number, number[]>();
        for (let g = 0; g < this.glyphCount; g++) {
          const c = c2.get(g) ?? 0;
          if (!byClass2.has(c)) byClass2.set(c, []);
          byClass2.get(c)!.push(g);
        }
        for (const left of firsts) {
          const row = at + 16 + (c1.get(left) ?? 0) * class2Count * record;
          for (let c = 0; c < class2Count; c++) {
            const value = xAdvance(row + c * record, f1);
            if (value) for (const right of byClass2.get(c) ?? []) add(left, right, value);
          }
        }
      }
    };
    for (const id of [...lookupIds].sort((a, b) => a - b)) {
      const lookup = lookups + gpos.getUint16(lookups + 2 + id * 2);
      const type = gpos.getUint16(lookup);
      for (let s = 0; s < gpos.getUint16(lookup + 4); s++) {
        const sub = lookup + gpos.getUint16(lookup + 6 + s * 2);
        if (type === 2) pairPos(sub);
        else if (type === 9 && gpos.getUint16(sub + 2) === 2) pairPos(sub + gpos.getUint32(sub + 4));
      }
    }
  }
}

/** Signed-area coverage accumulator for one blade (one extra column for the right edge). */
export class Raster {
  readonly acc: Float32Array;
  constructor(readonly w: number, readonly h: number) {
    this.acc = new Float32Array(w * h + 1 + 1);
  }

  line(x0: number, y0: number, x1: number, y1: number) {
    if (y0 === y1) return;
    let dir = 1;
    if (y0 > y1) { dir = -1; [x0, y0, x1, y1] = [x1, y1, x0, y0]; }
    const dxdy = (x1 - x0) / (y1 - y0);
    let x = x0;
    if (y0 < 0) x -= y0 * dxdy;
    const { acc, w } = this;
    for (let y = Math.max(0, Math.floor(y0)); y < Math.min(this.h, Math.ceil(y1)); y++) {
      const row = y * w;
      const dy = Math.min(y + 1, y1) - Math.max(y, y0);
      const xnext = x + dxdy * dy;
      const d = dy * dir;
      const xa = Math.min(x, xnext);
      const xb = Math.max(x, xnext);
      const xai = Math.floor(xa);
      const xbi = Math.ceil(xb);
      if (xbi <= xai + 1) {
        const xmf = 0.5 * (x + xnext) - xai;
        acc[row + xai] += d - d * xmf;
        acc[row + xai + 1] += d * xmf;
      } else {
        const s = 1 / (xb - xa);
        const xaf = xa - xai;
        const a0 = 0.5 * s * (1 - xaf) * (1 - xaf);
        const xbf = xb - xbi + 1;
        const am = 0.5 * s * xbf * xbf;
        acc[row + xai] += d * a0;
        if (xbi === xai + 2) acc[row + xai + 1] += d * (1 - a0 - am);
        else {
          const a1 = s * (1.5 - xaf);
          acc[row + xai + 1] += d * (a1 - a0);
          for (let xi = xai + 2; xi < xbi - 1; xi++) acc[row + xi] += d * s;
          const a2 = a1 + (xbi - xai - 3) * s;
          acc[row + xbi - 1] += d * (1 - a2 - am);
        }
        acc[row + xbi] += d * am;
      }
      x = xnext;
    }
  }

  quad(x0: number, y0: number, cx: number, cy: number, x1: number, y1: number) {
    const ddx = x0 - 2 * cx + x1;
    const ddy = y0 - 2 * cy + y1;
    const devsq = ddx * ddx + ddy * ddy;
    if (devsq < 0.333) { this.line(x0, y0, x1, y1); return; }
    const n = 1 + Math.floor(Math.sqrt(Math.sqrt(3 * devsq)));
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

  /** Coverage 0..1 per pixel (non-zero winding: |winding area| clamped to 1). */
  coverage(): Float32Array {
    const out = new Float32Array(this.w * this.h);
    let sum = 0;
    for (let i = 0; i < out.length; i++) {
      sum += this.acc[i];
      out[i] = Math.min(1, Math.abs(sum));
    }
    return out;
  }
}

/** Fraction of pixel column/row [p, p + 1) inside [a, b). */
const span = (p: number, a: number, b: number) => Math.max(0, Math.min(p + 1, b) - Math.max(p, a));

/** A line of text laid out the way canvas `fillText` does: glyphs, pen positions and width, in font units. */
export interface TextLayout { text: string; glyphs: number[]; xs: number[]; width: number }

export function layoutText(font: Font, text: string, fontName: string): TextLayout {
  const glyphs = [...text].map((ch) => {
    const glyph = font.glyph(ch.codePointAt(0)!);
    if (!glyph && ch.trim()) throw new Error(`signatlas: ${fontName} has no glyph for ${JSON.stringify(ch)} (in ${JSON.stringify(text)})`);
    return glyph;
  });
  let pen = 0;
  const xs: number[] = [];
  glyphs.forEach((glyph, i) => {
    xs.push(pen);
    pen += font.advance(glyph) + (i + 1 < glyphs.length ? font.kern(glyph, glyphs[i + 1]) : 0);
  });
  return { text, glyphs, xs, width: pen };
}

/** What fillText draws into: a coverage raster, or anything else that takes lines and quadratics in pixels. */
export interface OutlineSink {
  line(x0: number, y0: number, x1: number, y1: number): void;
  quad(x0: number, y0: number, cx: number, cy: number, x1: number, y1: number): void;
}

/** Accumulate a laid-out line into `raster`, its pen origin at (left, baseline) px, `scale` px per font unit. */
export function fillText(raster: OutlineSink, font: Font, layout: TextLayout, left: number, baseline: number, scale: number) {
  layout.glyphs.forEach((glyph, g) => {
    const ox = left + layout.xs[g] * scale;
    for (const { pts, on } of font.outline(glyph)) {
      const n = pts.length;
      const X = (k: number) => ox + pts[k % n][0] * scale;
      const Y = (k: number) => baseline - pts[k % n][1] * scale;
      // Start on an on-curve point (or the midpoint of two controls).
      let s = on.indexOf(true);
      let sx: number;
      let sy: number;
      if (s < 0) { s = 0; sx = (X(0) + X(1)) / 2; sy = (Y(0) + Y(1)) / 2; } else { sx = X(s); sy = Y(s); }
      let cx = sx;
      let cy = sy;
      let ctrl: Point | null = null;
      for (let k = 1; k <= n; k++) {
        const j = s + k;
        const x = X(j);
        const y = Y(j);
        if (on[j % n]) {
          if (ctrl) raster.quad(cx, cy, ctrl[0], ctrl[1], x, y);
          else raster.line(cx, cy, x, y);
          ctrl = null;
          cx = x;
          cy = y;
        } else {
          if (ctrl) {
            const mx = (ctrl[0] + x) / 2;
            const my = (ctrl[1] + y) / 2;
            raster.quad(cx, cy, ctrl[0], ctrl[1], mx, my);
            cx = mx;
            cy = my;
          }
          ctrl = [x, y];
        }
      }
      if (ctrl) raster.quad(cx, cy, ctrl[0], ctrl[1], sx, sy);
      else if (cx !== sx || cy !== sy) raster.line(cx, cy, sx, sy);
    }
  });
}

export function buildSignAtlas(texts: string[]): { atlas: SignAtlas; bytes: Uint8Array; gzip: Uint8Array; summary: string } {
  const t0 = performance.now();
  const font = new Font(readFileSync(FONT_FILE));
  const scale = FONT_PX / font.unitsPerEm;
  const layouts = texts.map((text) => {
    const layout = layoutText(font, text, 'Overpass');
    const width = layout.width * scale;
    return { ...layout, width, w: Math.ceil(width + PAD * 2) };
  });

  // Shelf-pack, widest first, each blade on the first row it fits (first-fit decreasing).
  const order = layouts.map((_, i) => i).sort((a, b) => layouts[b].w - layouts[a].w || (layouts[a].text < layouts[b].text ? -1 : 1));
  const rowFill: number[] = [];
  const place: [number, number][] = new Array(layouts.length);
  for (const i of order) {
    const w = layouts[i].w;
    if (w > ATLAS_WIDTH) throw new Error(`signatlas: blade ${JSON.stringify(layouts[i].text)} is wider than the atlas`);
    let row = rowFill.findIndex((used) => used + w <= ATLAS_WIDTH);
    if (row < 0) { row = rowFill.length; rowFill.push(0); }
    place[i] = [rowFill[row], row * SIGN_SLOT_PX];
    rowFill[row] += w;
  }
  const width = ATLAS_WIDTH;
  const height = rowFill.length * SIGN_SLOT_PX;
  const bytes = new Uint8Array(width * height);
  const slots: SignAtlas['slots'] = {};
  // The middle baseline: the em box's (hhea ascent/descent) centre on the slot centre, 2 px low.
  const baseline = SIGN_SLOT_PX / 2 + 2 + ((font.ascent - font.descent) / 2) * scale;
  // Border ring: outer edge 2.5 px in, inner edge 5.5 px in (a 3 px stroke on a rect 4 px in).
  const outer = BORDER_INSET - BORDER_WIDTH / 2;
  const inner = BORDER_INSET + BORDER_WIDTH / 2;
  layouts.forEach((layout, i) => {
    const [px, py] = place[i];
    const { w } = layout;
    const raster = new Raster(w, SIGN_SLOT_PX);
    const left = w / 2 - layout.width / 2;
    fillText(raster, font, layout, left, baseline, scale);
    const text = raster.coverage();
    for (let y = 0; y < SIGN_SLOT_PX; y++) {
      const ringY = span(y, outer, SIGN_SLOT_PX - outer);
      const holeY = span(y, inner, SIGN_SLOT_PX - inner);
      for (let x = 0; x < w; x++) {
        const border = span(x, outer, w - outer) * ringY - span(x, inner, w - inner) * holeY;
        const ink = text[y * w + x];
        // White lettering painted over the green and white blade.
        bytes[(py + y) * width + px + x] = Math.round(255 * (ink + (1 - ink) * border));
      }
    }
    slots[layout.text] = [px, py, w];
  });
  const file = stamped(bytes);
  const gzip = gzipSync(file, { level: 9 });
  const mb = (n: number) => (n / 1e6).toFixed(2);
  const summary = `sign atlas: ${texts.length} blades, ${width}x${height} R8 (${rowFill.length} rows, ${((layouts.reduce((s, l) => s + l.w, 0) / (width * rowFill.length)) * 100).toFixed(0)}% filled), ` +
    `${mb(bytes.length)} MB raw / ${mb(gzip.length)} MB gzip in ${((performance.now() - t0) / 1000).toFixed(1)}s`;
  return { atlas: { width, height, slot: SIGN_SLOT_PX, slots }, bytes: file, gzip, summary };
}
