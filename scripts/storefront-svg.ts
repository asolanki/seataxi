/**
 * Import a business's own vector logo (an SVG from its site or press kit) as a look record's
 * `art` pieces (scripts/lib/storefrontart.ts): every filled shape flattened, transforms applied,
 * scaled to the sign's real width in metres, y down from the logo's top-left, one piece per colour.
 * Recolour to match the sign as photographed with --colour; take stroked shapes as neon with --tube.
 *
 *   pnpm storefronts:svg logo.svg --width 2.1 [--colour '#1d3a66=#f4f1e8' ...] [--tube '#ff0000=0.025' ...]
 *   pnpm storefronts:svg https://example.com/logo.svg --width 1.4
 *
 * Handles path, rect, circle, ellipse, polygon, polyline and nested <g> transforms; skips <defs>,
 * clip paths, masks, gradients and <text> (convert text to outlines first) with a warning.
 */
import { readFile } from 'node:fs/promises';
import { parsePath, type ArtPiece } from './lib/storefrontart.ts';

const args = process.argv.slice(2);
const opt = (name: string) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const input = args[0];
const width = Number(opt('--width')[0]);
if (!input || !(width > 0)) throw new Error('usage: pnpm storefronts:svg <file or url> --width <m> [--colour from=to] [--tube colour[=width]]');
const remap = new Map(opt('--colour').map((s) => s.toLowerCase().split('=') as [string, string]));
const tubes = new Map(opt('--tube').map((s) => { const [c, w] = s.toLowerCase().split('='); return [c, Number(w) || 0.025] as const; }));
const svg = /^https?:/.test(input) ? await (await fetch(input)).text() : await readFile(input, 'utf8');

type Matrix = [number, number, number, number, number, number];
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
function parseTransform(t: string | undefined): Matrix {
  let m: Matrix = [1, 0, 0, 1, 0, 0];
  for (const [, fn, body] of (t ?? '').matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
    const v = body.split(/[\s,]+/).filter(Boolean).map(Number);
    const rad = ((v[0] ?? 0) * Math.PI) / 180;
    let n: Matrix = [1, 0, 0, 1, 0, 0];
    if (fn === 'matrix') n = v as Matrix;
    else if (fn === 'translate') n = [1, 0, 0, 1, v[0], v[1] ?? 0];
    else if (fn === 'scale') n = [v[0], 0, 0, v[1] ?? v[0], 0, 0];
    else if (fn === 'rotate') {
      const [cx, cy] = [v[1] ?? 0, v[2] ?? 0];
      n = multiply(multiply([1, 0, 0, 1, cx, cy], [Math.cos(rad), Math.sin(rad), -Math.sin(rad), Math.cos(rad), 0, 0]), [1, 0, 0, 1, -cx, -cy]);
    } else if (fn === 'skewX') n = [1, 0, Math.tan(rad), 1, 0, 0];
    else if (fn === 'skewY') n = [1, Math.tan(rad), 0, 1, 0, 0];
    m = multiply(m, n);
  }
  return m;
}
const NAMED: Record<string, string> = { black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff', yellow: '#ffff00', orange: '#ffa500', gray: '#808080', grey: '#808080' };
function colourOf(c: string | undefined): string | null {
  if (!c || c === 'none' || c.startsWith('url(')) return null;
  c = c.trim().toLowerCase();
  if (NAMED[c]) return NAMED[c];
  if (/^#[0-9a-f]{3}$/.test(c)) return `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}`;
  if (/^#[0-9a-f]{6}$/.test(c)) return c;
  const rgb = c.match(/^rgba?\(([^)]*)\)/);
  if (rgb) return `#${rgb[1].split(',').slice(0, 3).map((v) => Math.round(Number(v.replace('%', '')) * (v.includes('%') ? 2.55 : 1)).toString(16).padStart(2, '0')).join('')}`;
  return null;
}
const attrsOf = (tag: string) => Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)].map((m) => [m[1], m[2]]));
const styleOf = (a: Record<string, string>, key: string) => a.style?.match(new RegExp(`(?:^|;)\\s*${key}\\s*:\\s*([^;]+)`))?.[1] ?? a[key];

const root = attrsOf(svg.match(/<svg\b[^>]*>/)?.[0] ?? '');
const box = (root.viewBox ?? `0 0 ${parseFloat(root.width)} ${parseFloat(root.height)}`).split(/[\s,]+/).map(Number);
const scale = width / box[2];
const pieces = new Map<string, { kind: 'fill' | 'tube'; width?: number; d: string[] }>();
const stack: { m: Matrix; fill?: string; stroke?: string }[] = [{ m: [1, 0, 0, 1, 0, 0], fill: '#000000' }];
let skipDepth = 0;
for (const [tag, close, name, selfClose] of svg.matchAll(/<(\/?)([\w:-]+)\b[^>]*?(\/?)>/g)) {
  if (name === 'svg' && !close) continue;
  if (/^(defs|clipPath|mask|linearGradient|radialGradient|pattern|symbol|style|title|desc|metadata)$/.test(name)) {
    if (!close && !selfClose) skipDepth++;
    else if (close) skipDepth--;
    continue;
  }
  if (skipDepth > 0) continue;
  if (close) {
    if (name === 'g') stack.pop();
    continue;
  }
  const a = attrsOf(tag);
  const top = stack[stack.length - 1];
  const fillAttr = styleOf(a, 'fill');
  const strokeAttr = styleOf(a, 'stroke');
  const here = { m: multiply(top.m, parseTransform(a.transform)), fill: fillAttr === undefined ? top.fill : fillAttr, stroke: strokeAttr === undefined ? top.stroke : strokeAttr };
  if (name === 'g') {
    if (!selfClose) stack.push(here);
    continue;
  }
  if (/^(text|use|image)$/.test(name)) { console.warn(`storefront-svg: skipped <${name}> (convert it to outlines)`); continue; }
  const n = (k: string) => parseFloat(a[k] ?? '0');
  let d: string | undefined;
  if (name === 'path') d = a.d;
  else if (name === 'rect') d = `M${n('x')} ${n('y')} h${n('width')} v${n('height')} h${-n('width')} Z`;
  else if (name === 'circle') d = `M${n('cx') - n('r')} ${n('cy')} a${n('r')} ${n('r')} 0 1 0 ${2 * n('r')} 0 a${n('r')} ${n('r')} 0 1 0 ${-2 * n('r')} 0 Z`;
  else if (name === 'ellipse') d = `M${n('cx') - n('rx')} ${n('cy')} a${n('rx')} ${n('ry')} 0 1 0 ${2 * n('rx')} 0 a${n('rx')} ${n('ry')} 0 1 0 ${-2 * n('rx')} 0 Z`;
  else if (name === 'polygon' || name === 'polyline') d = `M${a.points}${name === 'polygon' ? ' Z' : ''}`;
  if (!d) continue;
  const fill = colourOf(here.fill);
  const stroke = colourOf(here.stroke);
  const asTube = stroke && tubes.has(stroke) ? stroke : fill && tubes.has(fill) ? fill : null;
  const colour = asTube ?? fill;
  if (!colour) continue;
  const m = here.m;
  // Flatten in the logo's own units, to 2 mm at the sign's size.
  const lines = parsePath(d, 0.002 / (scale * Math.hypot(m[0], m[1])));
  const out = lines.map((l) => 'M' + l.pts.map(([x, y]) => {
    const X = (m[0] * x + m[2] * y + m[4] - box[0]) * scale;
    const Y = (m[1] * x + m[3] * y + m[5] - box[1]) * scale;
    return `${X.toFixed(3)} ${Y.toFixed(3)}`;
  }).join(' L') + (l.closed || !asTube ? ' Z' : ''));
  const key = `${asTube ? 'tube' : 'fill'}|${colour}`;
  const piece = pieces.get(key) ?? { kind: asTube ? 'tube' as const : 'fill' as const, ...(asTube ? { width: tubes.get(asTube) } : {}), d: [] };
  piece.d.push(...out);
  pieces.set(key, piece);
}
const art: ArtPiece[] = [...pieces].map(([key, p]) => ({
  d: p.d.join(' '), colour: remap.get(key.split('|')[1]) ?? key.split('|')[1], kind: p.kind, ...(p.width ? { width: p.width } : {}),
}));
console.log(JSON.stringify(art));
console.error(`${art.length} pieces, ${(box[3] * scale).toFixed(3)} m tall at ${width} m wide`);
