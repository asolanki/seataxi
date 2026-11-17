/**
 * Rider portraits for the dispatch card: a flat, toon-shaded bust drawn on a canvas, in the same
 * spirit as the rest of the city (bold shapes, dark ink outline, no textures). The rider's kind of
 * ride picks the outfit and one telling accessory (a lanyard, scrubs, a Kraken jersey); the seed
 * picks skin tone, hair and glasses, so the same rider always looks the same.
 */

export type Accessory =
  | 'lanyard' | 'hoodie' | 'scrubs' | 'raincoat' | 'headphones' | 'vest' | 'sunhat' | 'phone'
  | 'beanie' | 'party' | 'jersey' | 'scarf' | 'flannel' | 'blazer';

export interface Look {
  /** Main garment color. */
  outfit: string;
  accessory: Accessory;
  /** Card background. */
  bg: string;
}

const INK = '#1c2430';
const SKIN = ['#f3d2b9', '#e8b994', '#d7a27a', '#c08560', '#9c6a48', '#7a4f33', '#5c3a25', '#f0c7a5'];
const HAIR = ['#1e1a17', '#3b2a20', '#5b3b24', '#8a5a33', '#b98a52', '#d8c08a', '#8d8d8d', '#e9e4dc', '#6b2f2a'];

function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shade(hex: string, k: number): string {
  const n = parseInt(hex.slice(1), 16);
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v * k)));
  return `rgb(${c(n >> 16)}, ${c((n >> 8) & 255)}, ${c(n & 255)})`;
}

/** Draw a portrait filling `canvas` (square). */
export function drawPortrait(canvas: HTMLCanvasElement, seed: number, look: Look) {
  const ctx = canvas.getContext('2d')!;
  const S = canvas.width;
  const u = S / 100; // draw in a 100-unit box
  const rnd = mulberry32(seed);
  const skin = SKIN[Math.floor(rnd() * SKIN.length)];
  const hair = HAIR[Math.floor(rnd() * HAIR.length)];
  const hairStyle = Math.floor(rnd() * 6); // 0 short, 1 long, 2 bun, 3 curly, 4 buzz, 5 bald
  const glasses = rnd() < 0.3;
  const smile = rnd() < 0.6;

  ctx.save();
  ctx.clearRect(0, 0, S, S);
  ctx.scale(u, u);
  ctx.lineJoin = 'round';
  ctx.lineWidth = 2.2;
  ctx.strokeStyle = INK;
  const fill = (color: string, path: () => void, stroke = true) => {
    ctx.beginPath(); path(); ctx.fillStyle = color; ctx.fill(); if (stroke) ctx.stroke();
  };

  // Background disc with a soft lower band, like a lit backdrop.
  fill(look.bg, () => ctx.arc(50, 50, 49, 0, Math.PI * 2), false);
  ctx.save();
  ctx.beginPath(); ctx.arc(50, 50, 49, 0, Math.PI * 2); ctx.clip();
  fill(shade(look.bg, 0.85), () => ctx.rect(0, 62, 100, 40), false);

  // Hood and long hair sit behind the head.
  if (look.accessory === 'hoodie' || look.accessory === 'raincoat') {
    fill(look.accessory === 'raincoat' ? '#f2c230' : look.outfit, () => ctx.ellipse(50, 44, 25, 27, 0, 0, Math.PI * 2));
  }
  if (hairStyle === 1) fill(hair, () => ctx.roundRect(29, 30, 42, 44, 14));

  // Shoulders and neck.
  fill(look.outfit, () => { ctx.moveTo(10, 104); ctx.bezierCurveTo(12, 76, 30, 70, 50, 70); ctx.bezierCurveTo(70, 70, 88, 76, 90, 104); ctx.closePath(); });
  fill(skin, () => ctx.roundRect(42, 56, 16, 18, 4));
  accessoryBody(ctx, look, fill);

  // Head.
  fill(skin, () => ctx.ellipse(50, 44, 17, 20, 0, 0, Math.PI * 2));
  // Ears.
  fill(skin, () => ctx.ellipse(33, 46, 3, 5, 0, 0, Math.PI * 2));
  fill(skin, () => ctx.ellipse(67, 46, 3, 5, 0, 0, Math.PI * 2));

  // Hair on top.
  if (hairStyle === 0 || hairStyle === 1) fill(hair, () => { ctx.ellipse(50, 33, 18, 11, 0, Math.PI, Math.PI * 2); ctx.lineTo(68, 38); ctx.quadraticCurveTo(50, 30, 32, 38); ctx.closePath(); });
  if (hairStyle === 2) { fill(hair, () => ctx.ellipse(50, 32, 18, 10, 0, Math.PI, Math.PI * 2)); fill(hair, () => ctx.arc(50, 20, 7, 0, Math.PI * 2)); }
  if (hairStyle === 3) for (let i = 0; i < 7; i++) fill(hair, () => ctx.arc(34 + i * 5.3, 29 + Math.abs(3 - i) * 1.5, 6, 0, Math.PI * 2));
  if (hairStyle === 4) fill(hair, () => ctx.ellipse(50, 33, 17, 8, 0, Math.PI, Math.PI * 2));

  // Face: eyes, brows, mouth.
  ctx.fillStyle = INK;
  for (const x of [43, 57]) { ctx.beginPath(); ctx.arc(x, 45, 1.8, 0, Math.PI * 2); ctx.fill(); }
  ctx.lineWidth = 1.6;
  ctx.beginPath(); ctx.moveTo(39, 40); ctx.lineTo(46, 39); ctx.moveTo(54, 39); ctx.lineTo(61, 40); ctx.stroke();
  ctx.beginPath();
  if (smile) { ctx.moveTo(44, 54); ctx.quadraticCurveTo(50, 58, 56, 54); } else { ctx.moveTo(45, 55); ctx.lineTo(55, 55); }
  ctx.stroke();
  if (glasses) {
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.roundRect(38, 41, 10, 8, 2); ctx.roundRect(52, 41, 10, 8, 2); ctx.moveTo(48, 45); ctx.lineTo(52, 45); ctx.stroke();
  }
  ctx.lineWidth = 2.2;
  accessoryHead(ctx, look, fill);
  ctx.restore();

  // Rim.
  ctx.beginPath(); ctx.arc(50, 50, 48.5, 0, Math.PI * 2); ctx.lineWidth = 2.5; ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.stroke();
  ctx.restore();
}

type Fill = (color: string, path: () => void, stroke?: boolean) => void;

function accessoryBody(ctx: CanvasRenderingContext2D, look: Look, fill: Fill) {
  switch (look.accessory) {
    case 'lanyard':
      ctx.beginPath(); ctx.moveTo(43, 70); ctx.lineTo(48, 90); ctx.moveTo(57, 70); ctx.lineTo(52, 90);
      ctx.strokeStyle = '#2f6fd0'; ctx.lineWidth = 2.5; ctx.stroke(); ctx.strokeStyle = INK; ctx.lineWidth = 2.2;
      fill('#ffffff', () => ctx.roundRect(43, 88, 14, 10, 1.5));
      fill('#2f6fd0', () => ctx.rect(43, 88, 14, 3), false);
      break;
    case 'scrubs':
      fill(shade(look.outfit, 0.8), () => { ctx.moveTo(42, 70); ctx.lineTo(50, 82); ctx.lineTo(58, 70); ctx.closePath(); });
      fill('#ffffff', () => ctx.roundRect(60, 82, 11, 7, 1));
      break;
    case 'vest':
      fill('#e9ecef', () => { ctx.moveTo(44, 70); ctx.lineTo(50, 100); ctx.lineTo(56, 70); ctx.closePath(); });
      ctx.beginPath(); ctx.moveTo(50, 74); ctx.lineTo(50, 100); ctx.stroke();
      break;
    case 'blazer':
      fill('#f4f1ea', () => { ctx.moveTo(44, 70); ctx.lineTo(50, 92); ctx.lineTo(56, 70); ctx.closePath(); });
      fill(shade(look.outfit, 0.75), () => { ctx.moveTo(40, 72); ctx.lineTo(48, 92); ctx.lineTo(44, 70); ctx.closePath(); });
      fill(shade(look.outfit, 0.75), () => { ctx.moveTo(60, 72); ctx.lineTo(52, 92); ctx.lineTo(56, 70); ctx.closePath(); });
      fill('#d63b3b', () => ctx.arc(64, 82, 2.2, 0, Math.PI * 2), false); // a city pin
      break;
    case 'jersey':
      fill('#99d9d9', () => ctx.rect(14, 86, 72, 5), false); // Kraken-ish ice-blue stripe
      fill('#c8102e', () => ctx.rect(14, 92, 72, 2), false);
      fill('#99d9d9', () => { ctx.moveTo(43, 70); ctx.lineTo(50, 78); ctx.lineTo(57, 70); ctx.closePath(); });
      break;
    case 'scarf':
      fill('#a0302f', () => ctx.roundRect(38, 66, 24, 9, 4));
      fill('#a0302f', () => ctx.roundRect(52, 70, 7, 22, 3));
      break;
    case 'flannel':
      ctx.save();
      ctx.beginPath(); ctx.moveTo(10, 104); ctx.bezierCurveTo(12, 76, 30, 70, 50, 70); ctx.bezierCurveTo(70, 70, 88, 76, 90, 104); ctx.closePath(); ctx.clip();
      ctx.strokeStyle = 'rgba(20,20,20,0.35)'; ctx.lineWidth = 2.5;
      for (let x = 14; x < 90; x += 8) { ctx.beginPath(); ctx.moveTo(x, 68); ctx.lineTo(x, 104); ctx.stroke(); }
      for (let y = 76; y < 104; y += 8) { ctx.beginPath(); ctx.moveTo(10, y); ctx.lineTo(90, y); ctx.stroke(); }
      ctx.restore();
      break;
    case 'raincoat':
    case 'hoodie':
      ctx.beginPath(); ctx.moveTo(46, 72); ctx.lineTo(45, 86); ctx.moveTo(54, 72); ctx.lineTo(55, 86); ctx.stroke(); // drawstrings
      break;
    case 'phone':
      fill('#1d1f24', () => ctx.roundRect(66, 66, 12, 20, 2));
      fill('#7fd6ff', () => ctx.roundRect(68, 68, 8, 14, 1), false);
      fill('#ff3b5c', () => ctx.arc(72, 64, 2.5, 0, Math.PI * 2), false); // live
      break;
    case 'party':
      for (const [x, y, c] of [[30, 84, '#ffd23f'], [62, 88, '#ff5fa2'], [44, 96, '#7fd6ff'], [74, 80, '#ffd23f']] as const) fill(c, () => ctx.arc(x, y, 2, 0, Math.PI * 2), false);
      break;
    default:
      break;
  }
}

function accessoryHead(ctx: CanvasRenderingContext2D, look: Look, fill: Fill) {
  switch (look.accessory) {
    case 'headphones':
      ctx.beginPath(); ctx.arc(50, 44, 21, Math.PI * 1.05, Math.PI * 1.95); ctx.lineWidth = 3.5; ctx.stroke(); ctx.lineWidth = 2.2;
      fill('#2b2f36', () => ctx.roundRect(28, 40, 7, 13, 3));
      fill('#2b2f36', () => ctx.roundRect(65, 40, 7, 13, 3));
      break;
    case 'sunhat':
      fill('#e9d9a8', () => ctx.ellipse(50, 30, 30, 6, 0, 0, Math.PI * 2));
      fill('#e9d9a8', () => ctx.ellipse(50, 26, 16, 9, 0, Math.PI, Math.PI * 2));
      fill('#3b6fb6', () => ctx.rect(35, 25, 30, 3), false);
      break;
    case 'beanie':
      fill(look.outfit === '#1d1f24' ? '#c84a2f' : '#1d1f24', () => { ctx.ellipse(50, 32, 18.5, 13, 0, Math.PI, Math.PI * 2); ctx.closePath(); });
      fill('#2b2f36', () => ctx.roundRect(31, 30, 38, 5, 2));
      break;
    case 'party':
      fill('#ffd23f', () => { ctx.moveTo(41, 26); ctx.lineTo(48, 8); ctx.lineTo(55, 26); ctx.closePath(); });
      break;
    case 'raincoat':
      fill('#f2c230', () => { ctx.ellipse(50, 30, 20, 13, 0, Math.PI, Math.PI * 2); ctx.closePath(); });
      break;
    default:
      break;
  }
}
