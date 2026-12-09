/**
 * Getting a picture or a clip out of the game: the system share sheet with the file where the
 * browser can share files (iOS, Android, macOS Safari), else a download; an X post with text and
 * the site's address; the clipboard. Nothing is uploaded anywhere.
 */

/** The address every shared thing points back to. */
export const SITE_URL = 'https://seataxi.adarshsolanki.com/';
/** The address as printed on an image: no scheme, no trailing slash. */
export const SITE_LABEL = SITE_URL.replace(/^https?:\/\//, '').replace(/\/$/, '');

/** `seataxi-<what>-2026-12-09-143207`: a file name that sorts by when it was made. */
export function fileName(what: string, ext: string, at = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `seataxi-${what}-${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}.${ext}`;
}

/** Whether the share sheet takes this file (feature-tested, so desktop Chrome on Windows can say yes too). */
export function canShareFile(file: File): boolean {
  return typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] });
}

/**
 * The share sheet with the file and a line of text. Needs a user gesture just before, so call it
 * from a click. Resolves false if the driver closed the sheet or the browser refused.
 */
export async function shareFile(file: File, text: string): Promise<boolean> {
  try {
    // The URL goes in the text: with both a file and `url`, some targets keep only one of them.
    await navigator.share({ files: [file], text: `${text} ${SITE_URL}` });
    return true;
  } catch {
    return false;
  }
}

/** Save to the downloads folder (or, on iOS, the Files prompt). */
export function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  // Long enough for the browser to have started reading it.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** A new tab with an X post drafted: the text and the site address (the file has to be attached by hand). */
export function postToX(text: string): void {
  const url = `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(SITE_URL)}`;
  open(url, '_blank', 'noopener');
}

/** The image itself on the clipboard where the browser allows it, else the text and address. Resolves what was copied. */
export async function copy(image: Blob | null, text: string): Promise<'image' | 'text' | null> {
  try {
    if (image && typeof ClipboardItem !== 'undefined' && ClipboardItem.supports?.(image.type) !== false) {
      await navigator.clipboard.write([new ClipboardItem({ [image.type]: image })]);
      return 'image';
    }
  } catch {
    // Fall through to the text: some browsers expose ClipboardItem but refuse images.
  }
  try {
    await navigator.clipboard.writeText(`${text} ${SITE_URL}`);
    return 'text';
  } catch {
    return null;
  }
}

/** A canvas as a PNG (or another type) blob. */
export function toBlob(canvas: HTMLCanvasElement, type = 'image/png', quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('share: the canvas would not encode'))), type, quality));
}

/**
 * The SeaTaxi wordmark as the title card has it: Rubik black italic in arcade yellow, a heavy ink
 * outline and a hard drop shadow. `x`, `y` are the baseline's start (or end, `align` 'right').
 */
export function drawWordmark(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, align: CanvasTextAlign = 'left'): void {
  ctx.save();
  ctx.font = `italic 900 ${size}px Rubik, Impact, sans-serif`;
  ctx.textAlign = align;
  ctx.textBaseline = 'alphabetic';
  ctx.lineJoin = 'round';
  const word = 'SEATAXI';
  const shadow = Math.max(1, Math.round(size * 0.08));
  ctx.fillStyle = '#0b0b0d';
  ctx.strokeStyle = '#0b0b0d';
  ctx.lineWidth = size * 0.2;
  ctx.strokeText(word, x + shadow * 0.4, y + shadow);
  ctx.fillText(word, x + shadow * 0.4, y + shadow);
  ctx.strokeText(word, x, y);
  ctx.fillStyle = '#ffe400';
  ctx.fillText(word, x, y);
  ctx.restore();
}

/** Every face the share images draw with, loaded before the first draw (canvas text does not wait). */
export function loadShareFonts(): Promise<unknown> {
  return Promise.all([
    'italic 900 40px Rubik', 'italic 800 40px Rubik', '900 40px Overpass', '800 40px Overpass', '600 40px Overpass',
    '900 40px Doto', '700 40px "IBM Plex Mono"', '500 40px "IBM Plex Mono"', '40px DSEG7',
  ].map((f) => document.fonts.load(f).catch(() => null)));
}
