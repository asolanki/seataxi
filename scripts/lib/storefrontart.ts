/**
 * Traced signs: a look record's sign may carry `art`, vector pieces traced from the real sign (or
 * the business's own published vector logo) in SVG path syntax, in metres on the sign's face with
 * y down from its top-left corner, like an SVG drawn in metres. A `fill` piece is painted (or lit)
 * area: fills of one colour become one signed distance field, rendered here at build time and
 * shipped in the art page of the stream tile the sign stands in (storefrontkit.ts pageArt). A
 * `tube` piece is neon: its path is the tube's centreline, built as a square tube that glows at
 * night (Facade.Neon). Nothing traced is rasterised on the client.
 */
import { signedField, SDF_SPREAD } from './glyphatlas.ts';

export interface ArtPiece {
  /** SVG path data (M L H V C S Q T A Z, absolute or relative), metres, y down from the face's top-left. */
  d: string;
  colour: string;
  kind: 'fill' | 'tube';
  /** Tube diameter, m (default 0.025). */
  width?: number;
}

/** A path flattened to polylines in metres: closed subpaths are rings. */
export interface Polyline { pts: [number, number][]; closed: boolean }

/** Flattening tolerance, m. */
const TOLERANCE = 0.002;
/** Field resolution: at most ART_MAX_PX on a layer's long side, and never finer than ART_PX_PER_M. */
const ART_MAX_PX = 256;
const ART_PX_PER_M = 320;

/** Parse SVG path data into polylines (arcs and curves flattened to `tolerance`, in the path's units). Throws on anything malformed. */
export function parsePath(d: string, tolerance = TOLERANCE): Polyline[] {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) ?? [];
  const out: Polyline[] = [];
  let cur: Polyline | null = null;
  let x = 0;
  let y = 0;
  let sx = 0;
  let sy = 0;
  // The last control point, for S and T.
  let qx = 0;
  let qy = 0;
  let prev = '';
  let i = 0;
  let cmd = '';
  const num = () => {
    const v = Number(tokens[i++]);
    if (!Number.isFinite(v)) throw new Error(`art path: expected a number in ${JSON.stringify(d.slice(0, 60))}`);
    return v;
  };
  // Arc flags may run together ("a1 1 0 01 2 3"): take one digit.
  const flag = () => {
    const t = tokens[i];
    if (t === undefined || !/^[01]/.test(t)) throw new Error(`art path: expected an arc flag in ${JSON.stringify(d.slice(0, 60))}`);
    if (t.length > 1) tokens[i] = t.slice(1);
    else i++;
    return Number(t[0]);
  };
  const lineTo = (nx: number, ny: number) => {
    if (!cur) { cur = { pts: [[x, y]], closed: false }; out.push(cur); }
    cur.pts.push([nx, ny]);
    x = nx;
    y = ny;
  };
  const cubic = (x1: number, y1: number, x2: number, y2: number, ex: number, ey: number) => {
    const len = Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(ex - x2, ey - y2);
    const n = Math.max(1, Math.min(64, Math.ceil(Math.sqrt(len / tolerance) / 2)));
    const [x0, y0] = [x, y];
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      const u = 1 - t;
      lineTo(u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * ex, u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * ey);
    }
    qx = x2;
    qy = y2;
  };
  const quad = (x1: number, y1: number, ex: number, ey: number) => {
    const len = Math.hypot(x1 - x, y1 - y) + Math.hypot(ex - x1, ey - y1);
    const n = Math.max(1, Math.min(64, Math.ceil(Math.sqrt(len / tolerance) / 2)));
    const [x0, y0] = [x, y];
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      const u = 1 - t;
      lineTo(u * u * x0 + 2 * u * t * x1 + t * t * ex, u * u * y0 + 2 * u * t * y1 + t * t * ey);
    }
    qx = x1;
    qy = y1;
  };
  // SVG arcs: endpoint to centre parameterisation (SVG 1.1 implementation notes, F.6.5).
  const arc = (rx: number, ry: number, rot: number, large: number, sweep: number, ex: number, ey: number) => {
    if (!rx || !ry) { lineTo(ex, ey); return; }
    const phi = (rot * Math.PI) / 180;
    const cos = Math.cos(phi);
    const sin = Math.sin(phi);
    const dx = (x - ex) / 2;
    const dy = (y - ey) / 2;
    const x1 = cos * dx + sin * dy;
    const y1 = -sin * dx + cos * dy;
    rx = Math.abs(rx);
    ry = Math.abs(ry);
    const lambda = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
    if (lambda > 1) { rx *= Math.sqrt(lambda); ry *= Math.sqrt(lambda); }
    const num2 = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
    const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num2 / (rx * rx * y1 * y1 + ry * ry * x1 * x1)));
    const cx1 = (k * rx * y1) / ry;
    const cy1 = (-k * ry * x1) / rx;
    const cx = cos * cx1 - sin * cy1 + (x + ex) / 2;
    const cy = sin * cx1 + cos * cy1 + (y + ey) / 2;
    const angle = (ux: number, uy: number, vx: number, vy: number) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    const t1 = angle(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry);
    let dt = angle((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry);
    if (!sweep && dt > 0) dt -= 2 * Math.PI;
    if (sweep && dt < 0) dt += 2 * Math.PI;
    const n = Math.max(2, Math.ceil(Math.abs(dt) / Math.acos(Math.max(-1, 1 - tolerance / Math.max(rx, ry))) / 2));
    for (let s = 1; s <= n; s++) {
      const t = t1 + (dt * s) / n;
      lineTo(cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin, cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos);
    }
  };
  while (i < tokens.length) {
    if (/[a-zA-Z]/.test(tokens[i])) cmd = tokens[i++];
    else if (!cmd) throw new Error(`art path: no command before ${tokens[i]}`);
    const rel = cmd === cmd.toLowerCase();
    const ox = rel ? x : 0;
    const oy = rel ? y : 0;
    switch (cmd.toUpperCase()) {
      case 'M': {
        x = num() + ox;
        y = num() + oy;
        sx = x;
        sy = y;
        cur = { pts: [[x, y]], closed: false };
        out.push(cur);
        // Further pairs after a moveto are linetos.
        cmd = rel ? 'l' : 'L';
        break;
      }
      case 'L': { const nx = num() + ox; lineTo(nx, num() + oy); break; }
      case 'H': lineTo(num() + ox, y); break;
      case 'V': lineTo(x, num() + oy); break;
      case 'C': { const a = [num() + ox, num() + oy, num() + ox, num() + oy, num() + ox, num() + oy]; cubic(a[0], a[1], a[2], a[3], a[4], a[5]); break; }
      case 'S': {
        const [rx1, ry1] = /[CS]/i.test(prev) ? [2 * x - qx, 2 * y - qy] : [x, y];
        const a = [num() + ox, num() + oy, num() + ox, num() + oy];
        cubic(rx1, ry1, a[0], a[1], a[2], a[3]);
        break;
      }
      case 'Q': { const a = [num() + ox, num() + oy, num() + ox, num() + oy]; quad(a[0], a[1], a[2], a[3]); break; }
      case 'T': {
        const [rx1, ry1] = /[QT]/i.test(prev) ? [2 * x - qx, 2 * y - qy] : [x, y];
        const nx = num() + ox;
        quad(rx1, ry1, nx, num() + oy);
        break;
      }
      case 'A': { const a = [num(), num(), num(), flag(), flag(), num() + ox, num() + oy]; arc(a[0], a[1], a[2], a[3], a[4], a[5], a[6]); break; }
      case 'Z': {
        if (cur) cur.closed = true;
        x = sx;
        y = sy;
        cur = null;
        break;
      }
      default: throw new Error(`art path: unknown command ${cmd}`);
    }
    prev = cmd;
  }
  return out.filter((p) => p.pts.length > 1);
}

/** One colour's fills as a field: its rect on the face (m), the field and its size (px). */
export interface ArtLayer { colour: string; x: number; y: number; w: number; h: number; field: Uint8Array; fw: number; fh: number }

/** Bounds of polylines, m. */
function boundsOf(lines: Polyline[]): [number, number, number, number] {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const l of lines) for (const [x, y] of l.pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return [x0, y0, x1, y1];
}

/** The fill pieces of a sign as fields, one per colour in order of first appearance (later colours draw on top). */
export function artLayers(pieces: ArtPiece[]): ArtLayer[] {
  const groups = new Map<string, Polyline[]>();
  for (const p of pieces) {
    if (p.kind !== 'fill') continue;
    const list = groups.get(p.colour) ?? [];
    list.push(...parsePath(p.d).map((l) => ({ pts: l.pts, closed: true })));
    groups.set(p.colour, list);
  }
  return [...groups].map(([colour, lines]) => {
    const [bx0, by0, bx1, by1] = boundsOf(lines);
    const ppm = Math.min(ART_PX_PER_M, ART_MAX_PX / Math.max(bx1 - bx0, by1 - by0, 0.01));
    // The field reaches SDF_SPREAD px past the outline, so the layer's rect does too.
    const pad = (SDF_SPREAD + 1) / ppm;
    const x = bx0 - pad;
    const y = by0 - pad;
    const fw = Math.ceil((bx1 - bx0 + 2 * pad) * ppm);
    const fh = Math.ceil((by1 - by0 + 2 * pad) * ppm);
    const segs: number[] = [];
    for (const l of lines) {
      for (let k = 0; k < l.pts.length; k++) {
        const a = l.pts[k];
        const b = l.pts[(k + 1) % l.pts.length];
        if (a[0] !== b[0] || a[1] !== b[1]) segs.push((a[0] - x) * ppm, (a[1] - y) * ppm, (b[0] - x) * ppm, (b[1] - y) * ppm);
      }
    }
    return { colour, x, y, w: fw / ppm, h: fh / ppm, field: signedField(segs, fw, fh), fw, fh };
  });
}

/** The art's extent, m: what a board carrying it needs. */
export function artSize(pieces: ArtPiece[]): [number, number] {
  const [, , x1, y1] = boundsOf(pieces.flatMap((p) => parsePath(p.d)));
  const tube = Math.max(0, ...pieces.filter((p) => p.kind === 'tube').map((p) => (p.width ?? 0.025) / 2));
  return [x1 + tube, y1 + tube];
}
