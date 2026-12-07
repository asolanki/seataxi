/**
 * Storefront lettering at runtime. A stream tile carries its signs' lines as glyph runs
 * (scripts/lib/storefrontkit.ts packRuns): per line a baseline start, facing, em size, ink, flags
 * and style, and per letter a glyph index and advance. Here they become quads that join the
 * tile's merged building mesh, cut out of the constant SDF glyph atlas (public/map/glyphs.bin) by
 * the facade shader's Facade.Lettering branch. The atlas positions ride in map.json (`glyphs`).
 */
import { viewOf, type BufferView } from './binview';
import type { MeshTileData, OpenedTile } from './streamtiles';

/** map.json `glyphs` (GlyphAtlasMeta in scripts/lib/glyphatlas.ts). */
export interface GlyphAtlasMeta {
  width: number;
  height: number;
  /** Atlas pixels per em, and the field's spread (px). */
  em: number;
  spread: number;
  chars: string;
  /** Per style: cap height (em), and per character x, y, w, h of its field and its left and top from pen and baseline, texels. */
  styles: Record<string, { cap: number; boxes: number[] }>;
}

/** A tile header's lettering sections. */
export interface LetterRunsView { lines: number; origin: BufferView; line: BufferView; ink: BufferView; kind: BufferView; glyph: BufferView }

/** A run's style index (LETTER_STYLES in scripts/lib/glyphatlas.ts). */
const STYLES = ['sans', 'serif', 'slab', 'script', 'display'];
/** Advances are 1/ADVANCE_UNITS em (glyphatlas.ts). */
const ADVANCE_UNITS = 128;
/** Facade.Lettering (scripts/lib/city.ts). */
const LETTERING = 13;

/** The quads of a tile's lettering, or nothing when the tile has none. */
export function decodeLetters(opened: OpenedTile, glyphs: GlyphAtlasMeta): MeshTileData | undefined {
  const view = opened.header.letters;
  if (!view) return undefined;
  const { buffer, base } = opened;
  const origin = viewOf<Float32Array>(buffer, view.origin, base);
  const line = viewOf<Uint16Array>(buffer, view.line, base);
  const ink = viewOf<Uint8Array>(buffer, view.ink, base);
  const kind = viewOf<Uint8Array>(buffer, view.kind, base);
  const glyph = viewOf<Uint8Array>(buffer, view.glyph, base);
  const boxesOf = STYLES.map((s) => glyphs.styles[s].boxes);
  // Count the drawn glyphs (spaces only advance).
  let quads = 0;
  for (let i = 0, g = 0; i < view.lines; i++) {
    const boxes = boxesOf[(kind[i] >> 4) & 7];
    for (let k = 0; k < line[i * 3 + 2]; k++, g += 2) if (boxes[glyph[g] * 6 + 2] > 0) quads++;
  }
  const pos = new Float32Array(quads * 12);
  const col = new Uint8Array(quads * 12);
  const attr = new Uint16Array(quads * 16);
  const idx = quads * 4 > 65535 ? new Uint32Array(quads * 6) : new Uint16Array(quads * 6);
  let q = 0;
  for (let i = 0, g = 0; i < view.lines; i++) {
    const boxes = boxesOf[(kind[i] >> 4) & 7];
    const turn = (line[i * 3] / 65536) * 2 * Math.PI;
    // Text runs to the right as seen facing it: right = (fz, -fx) for facing (fx, fz).
    const rx = Math.cos(turn);
    const rz = -Math.sin(turn);
    const em = line[i * 3 + 1] / 1000;
    const unit = em / glyphs.em;
    const ox = origin[i * 3];
    const oy = origin[i * 3 + 1];
    const oz = origin[i * 3 + 2];
    // Flags: the low four bits, and bit 7 (a bright lit face) as flag 16.
    const w = LETTERING + 16 * ((kind[i] & 15) | ((kind[i] & 128) >> 3));
    let pen = 0;
    for (let k = 0; k < line[i * 3 + 2]; k++, g += 2) {
      const b = glyph[g] * 6;
      const bw = boxes[b + 2];
      if (bw > 0) {
        const left = pen + boxes[b + 4] * unit;
        const right = left + bw * unit;
        const top = oy + boxes[b + 5] * unit;
        const bottom = top - boxes[b + 3] * unit;
        const u0 = boxes[b] * 10;
        const u1 = (boxes[b] + bw) * 10;
        const vTop = (boxes[b + 1] + 100) * 10;
        const vBottom = (boxes[b + 1] + boxes[b + 3] + 100) * 10;
        // Bottom-left, bottom-right, top-right, top-left; atlas rows run down from the glyph's top.
        for (let c = 0; c < 4; c++) {
          const n = q * 4 + c;
          const s = c === 0 || c === 3 ? left : right;
          pos[n * 3] = ox + rx * s;
          pos[n * 3 + 1] = c < 2 ? bottom : top;
          pos[n * 3 + 2] = oz + rz * s;
          col[n * 3] = ink[i * 3];
          col[n * 3 + 1] = ink[i * 3 + 1];
          col[n * 3 + 2] = ink[i * 3 + 2];
          attr[n * 4] = c === 0 || c === 3 ? u0 : u1;
          attr[n * 4 + 1] = c < 2 ? vBottom : vTop;
          attr[n * 4 + 3] = w;
        }
        const v0 = q * 4;
        idx[q * 6] = v0;
        idx[q * 6 + 1] = v0 + 1;
        idx[q * 6 + 2] = v0 + 2;
        idx[q * 6 + 3] = v0;
        idx[q * 6 + 4] = v0 + 2;
        idx[q * 6 + 5] = v0 + 3;
        q++;
      }
      pen += (glyph[g + 1] / ADVANCE_UNITS) * em;
    }
  }
  return { pos, col, attr, idx };
}
