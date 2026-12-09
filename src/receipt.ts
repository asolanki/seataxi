/**
 * The shift statement as a picture to share: the thermal receipt the meter printed, on the meter's
 * dark housing, with the wordmark, the day, the driver's handle and the site's address. Two sizes:
 * 1200×630 for link previews (the receipt beside the headline) and 1080×1350 for phones (the
 * receipt down the middle). Drawn on a 2D canvas in the statement's own faces and inks.
 */
import { drawWordmark, SITE_LABEL } from './share';

/** One printed line: a label, a small note under it, and the amount (positive; costs print in red). */
export interface StatementLine {
  label: string;
  note?: string;
  amount: number;
}

/** What the statement printed, in the numbers the picture needs. */
export interface Statement {
  /** "Wed, Dec 9" or the daily's own label. */
  day: string;
  /** Where it was driven (the picture prints the place with the real date, never the slot's weekday). */
  place: string;
  daily: boolean;
  rides: number;
  hours: number;
  earned: StatementLine[];
  costs: StatementLine[];
  takeHome: number;
  hourly: number;
  minimumWage: number;
  kept: number;
  verdict: 'below' | 'above' | 'paid';
  stamp: string;
  stampSub: string;
  tier: string;
  /** The board handle, once signed (or remembered from another day). */
  handle: string | null;
  /** The daily board's rank, once filed. */
  rank: number | null;
}

export type ReceiptFormat = 'wide' | 'tall';
export const RECEIPT_SIZES: Record<ReceiptFormat, { width: number; height: number }> = {
  wide: { width: 1200, height: 630 },
  tall: { width: 1080, height: 1350 },
};

const INK = '#222';
const GREY = '#7d776a';
const RED = '#b02318';
const GREEN = '#0f6b4a';
const PAPER = '#fbfaf5';
const AMBER = '#ffb000';
const LED = '#43ff7a';
const MONO = "'IBM Plex Mono', ui-monospace, monospace";
const SIGN = "Overpass, 'Arial Narrow', Arial, sans-serif";

const money = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The line the picture leads with, and the one under it: first person, the numbers doing the talking. */
export function headline(s: Statement): { big: string; small: string } {
  if (s.verdict === 'paid') return { big: `I paid ${money(-s.takeHome)} to work.`, small: `SeaTaxi kept ${money(s.kept)}. The lease is paid before you are.` };
  if (s.verdict === 'above') return { big: `${money(s.hourly)} an hour.`, small: `Above minimum wage. SeaTaxi has opened a review.` };
  const kept = s.kept > 0 ? ` SeaTaxi kept ${money(s.kept)}.` : '';
  return { big: `${money(s.hourly)} an hour.`, small: `Seattle minimum wage is ${money(s.minimumWage)}.${kept}` };
}

/** The post that goes with the picture (the site's address is added by whoever sends it). */
export function shareText(s: Statement): string {
  const shift = `${plural(s.rides, 'ride', 'rides')} in ${s.hours.toFixed(1)} h`;
  const lead = s.daily ? `Today's SeaTaxi shift${s.rank ? `, #${s.rank} on the board` : ''}: ` : 'One SeaTaxi shift: ';
  const kept = s.kept > 0 ? ` SeaTaxi kept ${money(s.kept)}.` : '';
  if (s.verdict === 'paid') return `${lead}${shift}, and I paid ${money(-s.takeHome)} for the privilege.${kept} The taxi is sold as self-driving.`;
  if (s.verdict === 'above') return `${lead}${shift}, ${money(s.takeHome)} take-home, above Seattle minimum wage. SeaTaxi has opened a review.`;
  const short = s.minimumWage * s.hours - s.takeHome;
  return `${lead}${shift}, ${money(s.takeHome)} take-home: ${money(short)} short of Seattle minimum wage.${kept} The taxi is sold as self-driving.`;
}

/** The picture at `format`'s size. Fonts must be loaded first (share.ts `loadShareFonts`). */
export function drawReceipt(s: Statement, format: ReceiptFormat): HTMLCanvasElement {
  const { width, height } = RECEIPT_SIZES[format];
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  housing(ctx, width, height);
  if (format === 'wide') drawWide(ctx, s, width, height);
  else drawTall(ctx, s, width, height);
  return canvas;
}

/** The meter housing: near-black with a soft light from above and a hazard stripe along the foot. */
function housing(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const g = ctx.createRadialGradient(w * 0.35, h * 0.2, 0, w * 0.35, h * 0.2, Math.max(w, h));
  g.addColorStop(0, '#26262c');
  g.addColorStop(0.55, '#111114');
  g.addColorStop(1, '#060607');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  hazard(ctx, 0, h - 12, w, 12);
}

function hazard(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.fillStyle = '#141416';
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = '#ffe400';
  for (let i = -h; i < w + h; i += 2 * h) {
    ctx.beginPath();
    ctx.moveTo(x + i, y + h);
    ctx.lineTo(x + i + h, y);
    ctx.lineTo(x + i + 2 * h, y);
    ctx.lineTo(x + i + h, y + h);
    ctx.fill();
  }
  ctx.restore();
}

/** Glowing LED-matrix lettering, as the meter's own labels. */
function ledText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, size: number, align: CanvasTextAlign = 'left') {
  ctx.save();
  ctx.font = `900 ${size}px Doto, monospace`;
  ctx.textAlign = align;
  ctx.fillStyle = AMBER;
  ctx.shadowColor = 'rgba(255, 138, 0, 0.6)';
  ctx.shadowBlur = size * 0.5;
  ctx.letterSpacing = `${(size * 0.1).toFixed(1)}px`;
  ctx.fillText(text.toUpperCase(), x, y);
  ctx.restore();
}

/** Text wrapped to `width`, drawn from `y` down; returns the y under the last line. */
function wrap(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, width: number, lineHeight: number): number {
  let line = '';
  for (const word of text.split(' ')) {
    const next = line ? `${line} ${word}` : word;
    if (line && ctx.measureText(next).width > width) {
      ctx.fillText(line, x, y);
      y += lineHeight;
      line = word;
    } else line = next;
  }
  if (line) ctx.fillText(line, x, y);
  return y + lineHeight;
}

/** `font` at the largest size up to `size` that fits `text` in `width`. */
function fit(ctx: CanvasRenderingContext2D, font: (px: number) => string, text: string, size: number, width: number): number {
  let px = size;
  ctx.font = font(px);
  while (px > 8 && ctx.measureText(text).width > width) ctx.font = font(--px);
  return px;
}

/** The footer every picture carries: who drove, and where to play. */
function credits(ctx: CanvasRenderingContext2D, s: Statement, x: number, y: number, size: number, align: CanvasTextAlign) {
  ctx.save();
  ctx.textAlign = align;
  ctx.font = `800 ${size}px ${SIGN}`;
  ctx.fillStyle = AMBER;
  ctx.fillText(SITE_LABEL, x, y);
  if (s.handle) {
    ctx.font = `700 ${Math.round(size * 0.78)}px ${MONO}`;
    ctx.fillStyle = '#c9c5ba';
    ctx.fillText(`Driver: ${s.handle}${s.rank ? ` · #${s.rank} today` : ''}`, x, y - size * 1.35);
  }
  ctx.restore();
}

function drawWide(ctx: CanvasRenderingContext2D, s: Statement, w: number, h: number) {
  const left = 64;
  drawWordmark(ctx, left, 112, 70);
  ledText(ctx, s.daily ? "Today's shift statement" : 'Shift statement', left + 4, 162, 21);
  const head = headline(s);
  ctx.fillStyle = '#fff';
  const big = fit(ctx, (px) => `900 ${px}px ${SIGN}`, head.big, 64, 520);
  ctx.fillText(head.big, left, 250 + (64 - big) * 0.4);
  ctx.font = `700 25px ${SIGN}`;
  ctx.fillStyle = '#c9c5ba';
  const after = wrap(ctx, head.small, left, 300, 500, 34);
  ctx.font = `500 17px ${MONO}`;
  ctx.fillStyle = '#9a958a';
  wrap(ctx, `${s.day} · ${s.place}`, left, after + 14, 500, 24);
  credits(ctx, s, left, h - 46, 25, 'left');

  // The receipt, fed out of the top of the frame and running off the bottom.
  const paperWidth = 460;
  ctx.save();
  ctx.translate(w - paperWidth - 56, 26);
  ctx.rotate(-0.035);
  paper(ctx, s, paperWidth, 1, h + 40, true);
  ctx.restore();
}

function drawTall(ctx: CanvasRenderingContext2D, s: Statement, w: number, h: number) {
  drawWordmark(ctx, w / 2, 128, 96, 'center');
  ledText(ctx, s.daily ? "Today's shift statement" : 'Shift statement', w / 2, 186, 26, 'center');
  const paperWidth = 760;
  const top = 236;
  // The paper's type as large as fits between the wordmark and the headline (everything on it scales together).
  const k = Math.min(1.55, (h - top - 300) / paper(ctx, s, paperWidth, 1, Infinity, false, true));
  ctx.save();
  ctx.translate((w - paperWidth) / 2, top);
  ctx.rotate(-0.02);
  const used = paper(ctx, s, paperWidth, k, Infinity, false);
  ctx.restore();
  const head = headline(s);
  const y = top + used + 84;
  ctx.textAlign = 'center';
  ctx.fillStyle = '#fff';
  fit(ctx, (px) => `900 ${px}px ${SIGN}`, head.big, 56, w - 120);
  ctx.fillText(head.big, w / 2, y);
  ctx.font = `700 27px ${SIGN}`;
  ctx.fillStyle = '#c9c5ba';
  wrap(ctx, head.small, w / 2, y + 44, w - 160, 36);
  ctx.textAlign = 'left';
  credits(ctx, s, w / 2, h - 44, 30, 'center');
}

/**
 * The thermal paper at the origin, `width` wide, its type at `k` times the statement's own sizes,
 * at most `room` tall (a long one is torn off with a zigzag). `open`: the paper runs off the bottom
 * instead (the wide picture). Returns the height drawn.
 */
function paper(ctx: CanvasRenderingContext2D, s: Statement, width: number, k: number, room: number, open: boolean, dry = false): number {
  const pad = 26 * k;
  const inner = width - 2 * pad;
  const lineH = 25 * k;
  // Lay out first, to know how tall the paper is.
  const ops: (() => void)[] = [];
  let y = pad + 20 * k;
  const add = (height: number, draw: (y: number) => void) => { const at = y; ops.push(() => draw(at)); y += height; };

  add(26 * k, (at) => {
    ctx.font = `700 ${22 * k}px ${MONO}`;
    ctx.fillStyle = INK;
    ctx.fillText('SHIFT STATEMENT', pad, at);
    ctx.font = `500 ${12 * k}px ${MONO}`;
    ctx.fillStyle = GREY;
    ctx.textAlign = 'right';
    ctx.fillText('No. 0042', width - pad, at);
    ctx.textAlign = 'left';
  });
  add(22 * k, (at) => {
    ctx.fillStyle = '#3b362c';
    fit(ctx, (px) => `500 ${px}px ${MONO}`, s.place, 15 * k, inner);
    ctx.fillText(s.place, pad, at);
  });
  add(24 * k, (at) => {
    ctx.font = `500 ${12 * k}px ${MONO}`;
    ctx.fillStyle = GREY;
    ctx.fillText(`${s.day} · ${plural(s.rides, 'ride', 'rides')} · ${s.hours.toFixed(1)} h on the clock`.toUpperCase(), pad, at);
  });
  add(14 * k, (at) => rule(ctx, pad, at - 6 * k, inner, k, 'dashed'));

  const section = (title: string, color: string, lines: StatementLine[], cost: boolean) => {
    add(26 * k, (at) => {
      ctx.fillStyle = color;
      ctx.fillRect(pad, at - 10 * k, 7 * k, 7 * k);
      ctx.font = `900 ${15 * k}px Doto, monospace`;
      ctx.letterSpacing = `${(1.8 * k).toFixed(1)}px`;
      ctx.fillText(title, pad + 14 * k, at - 2 * k);
      const end = pad + 14 * k + ctx.measureText(title).width + 10 * k;
      ctx.letterSpacing = '0px';
      ctx.fillStyle = 'rgba(34, 34, 34, 0.16)';
      ctx.fillRect(end, at - 8 * k, width - pad - end, 2 * k);
    });
    for (const line of lines) {
      add(lineH, (at) => leader(ctx, line.label, `${cost ? '−' : ''}${money(line.amount)}`, pad, at, inner, k, cost ? RED : INK));
      if (line.note) {
        add(17 * k, (at) => {
          ctx.font = `500 ${11 * k}px ${MONO}`;
          ctx.fillStyle = '#8a8172';
          ctx.textAlign = 'right';
          ctx.fillText(line.note!.toUpperCase(), width - pad, at - 4 * k);
          ctx.textAlign = 'left';
        });
      }
    }
    y += 6 * k;
  };
  section('EARNED', GREEN, s.earned, false);
  section('COSTS', RED, s.costs, true);

  add(12 * k, (at) => rule(ctx, pad, at - 2 * k, inner, k, 'double'));
  add(30 * k, (at) => {
    ctx.font = `italic 900 ${20 * k}px Rubik, sans-serif`;
    ctx.fillStyle = '#14130f';
    ctx.fillText('TAKE-HOME', pad, at + 4 * k);
    ctx.font = `500 ${11 * k}px ${MONO}`;
    ctx.fillStyle = GREY;
    ctx.textAlign = 'right';
    ctx.fillText('AFTER EVERY COST', width - pad, at + 2 * k);
    ctx.textAlign = 'left';
  });
  const panelH = 62 * k;
  add(panelH + 28 * k, (at) => ledPanel(ctx, s.takeHome, pad, at, inner, panelH, k));
  add(24 * k, (at) => {
    const rate = `${money(s.hourly)}/h`;
    ctx.font = `700 ${13.5 * k}px ${MONO}`;
    ctx.fillStyle = s.verdict === 'above' ? INK : RED;
    ctx.fillText(rate, pad, at);
    const x = pad + ctx.measureText(rate).width;
    ctx.font = `500 ${13.5 * k}px ${MONO}`;
    ctx.fillStyle = '#5c564a';
    ctx.fillText(` · Seattle minimum wage ${money(s.minimumWage)}/h`, x, at);
  });
  const stampH = 78 * k;
  add(stampH + 36 * k, (at) => stamp(ctx, s, pad, at + 4 * k, inner, stampH, k));
  add(22 * k, (at) => {
    ctx.font = `500 ${13 * k}px ${MONO}`;
    ctx.fillStyle = INK;
    const kept = `SeaTaxi kept ${money(s.kept)}`;
    ctx.fillText(kept, pad, at);
    ctx.font = `700 ${13 * k}px ${MONO}`;
    ctx.textAlign = 'right';
    ctx.fillStyle = '#5c564a';
    ctx.fillText(s.tier.toUpperCase(), width - pad, at);
    ctx.textAlign = 'left';
  });
  add(40 * k, (at) => barcode(ctx, pad, at - 6 * k, inner, 22 * k, s));
  add(12 * k, (at) => {
    ctx.font = `500 ${10 * k}px ${MONO}`;
    ctx.fillStyle = GREY;
    ctx.textAlign = 'center';
    ctx.fillText('THANK YOU FOR DRIVING · KEEP THIS STATEMENT', width / 2, at);
    ctx.textAlign = 'left';
  });
  if (dry) return y + pad;
  const height = open ? room : Math.min(room, y + pad);
  // The paper, then everything printed on it, clipped to the tear.
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = 30;
  ctx.shadowOffsetY = 12;
  ctx.fillStyle = PAPER;
  tornPath(ctx, width, height, 9 * k, open);
  ctx.fill();
  ctx.restore();
  ctx.save();
  tornPath(ctx, width, height, 9 * k, open);
  ctx.clip();
  // Faint thermal banding.
  ctx.fillStyle = 'rgba(34, 34, 34, 0.025)';
  for (let by = 0; by < height; by += 5 * k) ctx.fillRect(0, by, width, 1);
  ctx.textBaseline = 'alphabetic';
  for (const op of ops) op();
  ctx.restore();
  return height;
}

/** A paper outline with a zigzag tear at the top and, unless `open`, at the bottom. */
function tornPath(ctx: CanvasRenderingContext2D, w: number, h: number, tooth: number, open: boolean) {
  ctx.beginPath();
  ctx.moveTo(0, tooth);
  for (let x = 0; x < w; x += 2 * tooth) {
    ctx.lineTo(Math.min(w, x + tooth), 0);
    ctx.lineTo(Math.min(w, x + 2 * tooth), tooth);
  }
  if (open) {
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
  } else {
    ctx.lineTo(w, h - tooth);
    for (let x = w; x > 0; x -= 2 * tooth) {
      ctx.lineTo(Math.max(0, x - tooth), h);
      ctx.lineTo(Math.max(0, x - 2 * tooth), h - tooth);
    }
  }
  ctx.closePath();
}

function rule(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, k: number, kind: 'dashed' | 'double') {
  ctx.save();
  ctx.strokeStyle = kind === 'dashed' ? 'rgba(34, 34, 34, 0.3)' : INK;
  ctx.lineWidth = (kind === 'dashed' ? 2 : 1.5) * k;
  if (kind === 'dashed') ctx.setLineDash([6 * k, 4 * k]);
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + w, y);
  if (kind === 'double') {
    ctx.moveTo(x, y + 4 * k);
    ctx.lineTo(x + w, y + 4 * k);
  }
  ctx.stroke();
  ctx.restore();
}

/** "Fares ........ $38.00": label, a dotted leader, the amount. */
function leader(ctx: CanvasRenderingContext2D, label: string, value: string, x: number, y: number, w: number, k: number, color: string) {
  ctx.font = `500 ${15 * k}px ${MONO}`;
  ctx.fillStyle = '#2b2721';
  ctx.fillText(label, x, y);
  const lw = ctx.measureText(label).width;
  ctx.font = `700 ${15 * k}px ${MONO}`;
  ctx.fillStyle = color;
  ctx.textAlign = 'right';
  ctx.fillText(value, x + w, y);
  ctx.textAlign = 'left';
  const vw = ctx.measureText(value).width;
  ctx.save();
  ctx.strokeStyle = 'rgba(34, 34, 34, 0.3)';
  ctx.lineWidth = 2 * k;
  ctx.setLineDash([2 * k, 3 * k]);
  ctx.beginPath();
  ctx.moveTo(x + lw + 8 * k, y - 2 * k);
  ctx.lineTo(x + w - vw - 8 * k, y - 2 * k);
  ctx.stroke();
  ctx.restore();
}

/** The take-home on a 7-segment face printed into the paper. */
function ledPanel(ctx: CanvasRenderingContext2D, value: number, x: number, y: number, w: number, h: number, k: number) {
  ctx.save();
  const g = ctx.createLinearGradient(0, y, 0, y + h);
  g.addColorStop(0, '#17171b');
  g.addColorStop(0.62, '#08080a');
  g.addColorStop(1, '#040405');
  ctx.fillStyle = g;
  roundRect(ctx, x, y, w, h, 5 * k);
  ctx.fill();
  const neg = value < 0;
  const digits = Math.abs(value).toFixed(2);
  const size = 40 * k;
  ctx.font = `${size}px DSEG7, monospace`;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  // Unlit segments behind the lit ones, as on a real meter.
  ctx.fillStyle = 'rgba(67, 255, 122, 0.1)';
  ctx.fillText('8'.repeat(Math.max(4, digits.length - 1)).replace(/(.{2})$/, '.$1'), x + w - 14 * k, y + h / 2 + 2 * k);
  ctx.fillStyle = neg ? '#ff2d2d' : LED;
  ctx.shadowColor = neg ? 'rgba(255, 45, 45, 0.6)' : 'rgba(67, 255, 122, 0.5)';
  ctx.shadowBlur = 16 * k;
  ctx.fillText(digits, x + w - 14 * k, y + h / 2 + 2 * k);
  const dw = ctx.measureText('8'.repeat(Math.max(4, digits.length - 1)) + '.').width;
  ctx.font = `800 ${21 * k}px ${SIGN}`;
  ctx.fillStyle = AMBER;
  ctx.shadowColor = 'rgba(255, 138, 0, 0.5)';
  ctx.shadowBlur = 8 * k;
  ctx.fillText(neg ? '−$' : '$', x + w - 22 * k - dw, y + h / 2 + 2 * k);
  ctx.restore();
}

/** The verdict, rubber-stamped across the paper at a slant. */
function stamp(ctx: CanvasRenderingContext2D, s: Statement, x: number, y: number, w: number, h: number, k: number) {
  const color = s.verdict === 'above' ? GREEN : '#c40000';
  ctx.save();
  ctx.translate(x + w / 2, y + h / 2);
  ctx.rotate(-0.07);
  ctx.globalAlpha = 0.9;
  ctx.globalCompositeOperation = 'multiply';
  ctx.strokeStyle = color;
  ctx.lineWidth = 5 * k;
  const bw = w * 0.96, bh = h;
  roundRect(ctx, -bw / 2, -bh / 2, bw, bh, 8 * k);
  ctx.stroke();
  ctx.lineWidth = 1.6 * k;
  roundRect(ctx, -bw / 2 + 6 * k, -bh / 2 + 6 * k, bw - 12 * k, bh - 12 * k, 5 * k);
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  fit(ctx, (px) => `italic 900 ${px}px Rubik, sans-serif`, s.stamp.toUpperCase(), 30 * k, bw - 40 * k);
  ctx.fillText(s.stamp.toUpperCase(), 0, 4 * k);
  fit(ctx, (px) => `500 ${px}px ${MONO}`, s.stampSub.toUpperCase(), 12 * k, bw - 40 * k);
  ctx.fillText(s.stampSub.toUpperCase(), 0, 25 * k);
  // Uneven ink: knock out specks so the stamp reads as pressed, not printed.
  ctx.globalCompositeOperation = 'destination-out';
  let seed = Math.round(Math.abs(s.takeHome) * 100) + 7;
  for (let i = 0; i < 260; i++) {
    seed = (seed * 16807) % 2147483647;
    const px = ((seed % 1000) / 1000 - 0.5) * bw;
    seed = (seed * 16807) % 2147483647;
    const py = ((seed % 1000) / 1000 - 0.5) * bh;
    ctx.fillRect(px, py, 1.6 * k, 1.6 * k);
  }
  ctx.restore();
}

/** A barcode, the same for the same statement. */
function barcode(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, s: Statement) {
  let seed = Math.round(s.takeHome * 100 + s.rides * 7919 + s.hours * 104729) & 0x7fffffff || 1;
  ctx.fillStyle = INK;
  for (let at = x; at < x + w;) {
    seed = (seed * 16807) % 2147483647;
    const bar = 1 + (seed % 4);
    seed = (seed * 16807) % 2147483647;
    const gap = 1 + (seed % 3);
    ctx.fillRect(at, y, Math.min(bar, x + w - at), h);
    at += bar + gap;
  }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}
