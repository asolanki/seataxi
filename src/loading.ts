/**
 * The boot screen: a King County Metro LED headsign (route box, amber dot-matrix copy, a row of
 * LEDs filling with the map download) hanging over a dark backdrop. Self-contained — it creates
 * its own markup and stylesheet and removes both on `done()`, so index.html stays untouched.
 */
import './fonts';

export interface LoadingScreen {
  /** Report download/decode progress; `total === 0` means the size is unknown (indeterminate LEDs). */
  progress(loaded: number, total: number, label: string): void;
  /** Fade the screen out, then remove its DOM and stylesheet. Safe to call twice. */
  done(): void;
}

/** Satire, in rotation while the map streams. */
const TIPS = [
  'Calibrating lidar against seagulls',
  'Downloading Seattle (rain not included)',
  'Teaching the model what a Subaru is',
  'Negotiating a four-way stop in Ballard',
  'Explaining to the DMV that this counts as a job',
  'Warming up the turn signals (they are optional)',
  'Asking the ferry to move over',
  'Reading chapter 3 of the ethics handbook',
  'Checking whether Pike Place is uphill both ways',
  'Bribing the GPS with a latte',
  'Confirming the Space Needle is not a lidar artifact',
  'Compiling excuses for the next crash',
];

/** How long each tip stays up (ms); long enough for one pass of the LED ticker. */
const TIP_INTERVAL_MS = 6200;
/** Fade-out length on completion (ms). */
const EXIT_MS = 360;
/** Number of LEDs in the progress row. */
const LED_COUNT = 32;
/** Fraction of the LED row lit while the download size is still unknown. */
const UNKNOWN_SHARE = 0.28;

const STYLE = `
  #st-loading {
    position: fixed; inset: 0; z-index: 1000; display: grid; place-items: center;
    box-sizing: border-box; padding: 18px;
    background: radial-gradient(120% 100% at 50% 18%, #15151b 0%, #0a0a0d 55%, #040405 100%);
    font-family: 'Doto', monospace; color: #ffb000;
    opacity: 1; transition: opacity ${EXIT_MS}ms ease; pointer-events: auto;
  }
  #st-loading.st-exit { opacity: 0; pointer-events: none; }

  #st-loading .st-sign {
    zoom: var(--ui, 1);
    width: min(980px, calc(92vw / var(--ui, 1))); box-sizing: border-box; padding: 10px;
    border-radius: 14px;
    background: linear-gradient(180deg, #3b3b42 0%, #24242a 22%, #131317 62%, #09090b 100%);
    box-shadow:
      0 0 0 1px #000, 0 0 0 3px #222226,
      0 26px 70px rgba(0, 0, 0, 0.75), inset 0 1px 0 rgba(255, 255, 255, 0.2);
  }
  #st-loading .st-housing {
    display: flex; align-items: center; gap: 9px; padding: 1px 5px 9px;
    font-family: 'Overpass', sans-serif; font-weight: 800; font-size: 9.5px;
    line-height: 1; letter-spacing: 0.14em; text-transform: uppercase; color: #aaa59c;
  }
  #st-loading .st-lamp {
    width: 7px; height: 7px; border-radius: 50%; background: #ffb000;
    box-shadow: 0 0 8px rgba(255, 138, 0, 0.9);
  }
  #st-loading .st-housing-side { margin-left: auto; color: #6f6a63; }

  #st-loading .st-face {
    position: relative; display: grid; overflow: hidden;
    grid-template-columns: auto minmax(0, 1fr);
    grid-template-areas: "route dest" "route status" "leds leds" "tip tip";
    gap: 5px 14px; padding: 14px 16px 11px;
    border-radius: 6px; background: #050506;
    box-shadow: inset 0 0 0 1px #1b1b1c, inset 0 0 46px rgba(255, 176, 0, 0.06);
  }
  #st-loading .st-face::after {
    content: ""; position: absolute; inset: 0; pointer-events: none;
    background-image: radial-gradient(rgba(255, 176, 0, 0.09) 1px, transparent 1.3px);
    background-size: 6px 6px; opacity: 0.5; mix-blend-mode: screen;
  }

  #st-loading .st-route {
    grid-area: route; display: grid; place-items: center;
    min-width: 70px; padding: 0 12px; box-sizing: border-box;
    background: #f2f0e6; color: #08080a; border-radius: 3px;
    font-family: 'Overpass', sans-serif; font-weight: 900;
    font-size: 40px; line-height: 1; letter-spacing: -0.02em;
    box-shadow: 0 0 22px rgba(242, 240, 230, 0.12);
  }

  #st-loading .st-dest {
    grid-area: dest; align-self: end; min-width: 0;
    font-weight: 900; font-size: clamp(22px, 3.4vw, 52px); line-height: 1;
    letter-spacing: 0.01em; text-transform: uppercase; white-space: nowrap;
    overflow: hidden; color: #ffb000;
    animation: st-glow 3.4s ease-in-out infinite;
  }
  #st-loading .st-dest .st-arrow { color: #ffd873; padding: 0 0.14em; }
  #st-loading .st-dest .st-now { color: #e09a05; }

  #st-loading .st-status {
    grid-area: status; display: flex; align-items: center; gap: 12px; min-width: 0;
    font-weight: 700; font-size: clamp(13px, 1.45vw, 19px); line-height: 1.2;
    letter-spacing: 0.01em; text-transform: uppercase; color: #ffb000;
  }
  #st-loading .st-status .st-ticker { flex: 1 1 auto; min-width: 0; }
  #st-loading .st-pct {
    flex: 0 0 auto; font-weight: 900; color: #ffd167;
    font-variant-numeric: tabular-nums; text-shadow: 0 0 9px rgba(255, 138, 0, 0.55);
  }
  #st-loading .st-pct.st-flicker { animation: st-flick 200ms steps(2, end) 1; }

  #st-loading .st-ticker { display: block; overflow: hidden; white-space: nowrap; }
  #st-loading .st-ticker-track { display: inline-flex; width: max-content; will-change: transform; }
  #st-loading .st-run .st-ticker-track { animation: st-scroll var(--st-dur, 16s) linear infinite; }
  #st-loading .st-run .st-ticker-track > span { padding-right: var(--st-gap, 56px); }
  #st-loading .st-ghost { display: none; }
  #st-loading .st-run .st-ghost { display: inline; }

  #st-loading .st-leds {
    grid-area: leds; display: flex; align-items: center; justify-content: space-between;
    gap: 4px; margin-top: 7px; padding-top: 8px; min-height: 16px;
    border-top: 1px solid rgba(255, 176, 0, 0.16);
  }
  #st-loading .st-leds i {
    flex: 1 1 0; min-width: 3px; max-width: 13px; height: 10px;
    border-radius: 999px; background: #241605;
    box-shadow: inset 0 0 0 1px #000, inset 0 1px 1px rgba(255, 176, 0, 0.08);
    transition: background 120ms linear, box-shadow 120ms linear;
  }
  #st-loading .st-leds i.st-on {
    background: #ffb000;
    box-shadow: 0 0 7px rgba(255, 138, 0, 0.75), inset 0 0 0 1px rgba(255, 214, 120, 0.55);
  }
  #st-loading .st-leds.st-unknown i.st-on { animation: st-wave 1.15s ease-in-out infinite; }

  #st-loading .st-tiprow {
    grid-area: tip; min-width: 0; margin-top: 7px; padding-top: 8px;
    border-top: 1px solid rgba(255, 176, 0, 0.16);
    font-weight: 700; font-size: clamp(12px, 1.3vw, 17px); line-height: 1.25;
    letter-spacing: 0.01em; text-transform: uppercase; color: #d99500;
  }

  #st-loading .st-foot {
    display: flex; align-items: center; justify-content: space-between; gap: 14px;
    padding: 8px 8px 3px;
    font-family: 'IBM Plex Mono', monospace; font-size: 9px; line-height: 1.4;
    letter-spacing: 0.02em; color: #7d786c;
  }
  #st-loading .st-detail { font-variant-numeric: tabular-nums; white-space: nowrap; }
  #st-loading .st-credit { text-align: right; }
  #st-loading .st-credit a { color: inherit; text-decoration: none; }
  #st-loading .st-credit a:hover { text-decoration: underline; }

  @keyframes st-scroll { from { transform: translateX(0); } to { transform: translateX(-50%); } }
  @keyframes st-glow {
    0%, 100% { text-shadow: 0 0 10px rgba(255, 138, 0, 0.6), 0 0 28px rgba(255, 138, 0, 0.24); }
    50% { text-shadow: 0 0 14px rgba(255, 138, 0, 0.8), 0 0 40px rgba(255, 138, 0, 0.34); }
  }
  @keyframes st-flick {
    0% { opacity: 0.2; } 40% { opacity: 1; } 70% { opacity: 0.55; } 100% { opacity: 1; }
  }
  @keyframes st-wave {
    0%, 100% { opacity: 0.35; } 50% { opacity: 1; }
  }

  @media (max-width: 560px) {
    #st-loading { padding: 12px; }
    #st-loading .st-sign { padding: 8px; border-radius: 11px; }
    #st-loading .st-face { padding: 11px 12px 9px; gap: 4px 10px; }
    #st-loading .st-route { min-width: 54px; font-size: 30px; }
    #st-loading .st-housing { font-size: 8px; letter-spacing: 0.1em; }
    #st-loading .st-foot { padding: 7px 5px 2px; font-size: 8px; gap: 8px; }
  }
  @media (max-height: 460px) {
    #st-loading { padding: 10px; }
    #st-loading .st-sign { padding: 7px; }
    #st-loading .st-housing { padding-bottom: 6px; }
    #st-loading .st-face { padding: 9px 11px 7px; gap: 3px 10px; }
    #st-loading .st-route { min-width: 50px; font-size: 27px; }
    #st-loading .st-leds { margin-top: 5px; padding-top: 6px; min-height: 13px; }
    #st-loading .st-tiprow { margin-top: 5px; padding-top: 6px; }
    #st-loading .st-foot { padding: 5px 5px 1px; }
  }
  @media (prefers-reduced-motion: reduce) {
    #st-loading, #st-loading .st-leds i, #st-loading .st-pct { transition: none; animation: none; }
    #st-loading .st-dest { animation: none; }
    #st-loading .st-run .st-ticker-track { animation: none; }
    #st-loading .st-ghost { display: none !important; }
    #st-loading .st-ticker { white-space: normal; }
    #st-loading .st-ticker-track { display: block; width: auto; }
    #st-loading .st-run .st-ticker-track > span { padding-right: 0; }
    #st-loading .st-leds.st-unknown i.st-on { animation: none; opacity: 1; }
  }
`;

const mb = (bytes: number) => (bytes >= 1e6 ? `${(bytes / 1e6).toFixed(bytes >= 1e7 ? 0 : 1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`);

export function showLoading(): LoadingScreen {
  const style = document.createElement('style');
  style.id = 'st-loading-style';
  style.textContent = STYLE;

  const root = document.createElement('div');
  root.id = 'st-loading';
  root.innerHTML = `
    <div class="st-sign" role="dialog" aria-label="Loading SeaTaxi">
      <div class="st-housing" aria-hidden="true">
        <span class="st-lamp"></span>
        <span>King County Metro</span>
        <span class="st-housing-side">Dispatch · coach 0042</span>
      </div>
      <div class="st-face">
        <div class="st-route" aria-hidden="true">ST</div>
        <div class="st-dest">SeaTaxi <span class="st-arrow">▸</span> <span class="st-now">Now boarding</span></div>
        <div class="st-status">
          <span class="st-ticker st-label-ticker"><span class="st-ticker-track"><span class="st-label" role="status" aria-live="polite">Connecting to dispatch</span><span class="st-ghost st-label-ghost" aria-hidden="true"></span></span></span>
          <span class="st-pct" aria-hidden="true"></span>
        </div>
        <div class="st-leds" role="progressbar" aria-label="Map download" aria-valuemin="0" aria-valuemax="100"></div>
        <div class="st-tiprow">
          <span class="st-ticker st-tip-ticker"><span class="st-ticker-track"><span class="st-tip"></span><span class="st-ghost st-tip-ghost" aria-hidden="true"></span></span></span>
        </div>
      </div>
      <div class="st-foot">
        <span class="st-detail"></span>
        <span class="st-credit"><a href="https://adarshsolanki.com" target="_blank" rel="noopener">built by adarsh solanki</a> · © OpenStreetMap contributors (ODbL) · Elevation: USGS 3DEP</span>
      </div>
    </div>`;
  document.head.append(style);
  document.body.append(root);

  const labelEl = root.querySelector<HTMLElement>('.st-label')!;
  const labelGhost = root.querySelector<HTMLElement>('.st-label-ghost')!;
  const labelTicker = root.querySelector<HTMLElement>('.st-label-ticker')!;
  const pctEl = root.querySelector<HTMLElement>('.st-pct')!;
  const leds = root.querySelector<HTMLElement>('.st-leds')!;
  const detail = root.querySelector<HTMLElement>('.st-detail')!;
  const tipEl = root.querySelector<HTMLElement>('.st-tip')!;
  const tipGhost = root.querySelector<HTMLElement>('.st-tip-ghost')!;
  const tipTicker = root.querySelector<HTMLElement>('.st-tip-ticker')!;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const dots: HTMLElement[] = [];
  for (let i = 0; i < LED_COUNT; i++) {
    const dot = document.createElement('i');
    dot.style.animationDelay = `${i * 45}ms`;
    leds.append(dot);
    dots.push(dot);
  }

  /** LEDs are the progress bar: light the first `lit` cells, darken the rest. */
  const paintDots = (lit: number) => {
    for (let i = 0; i < dots.length; i++) dots[i].classList.toggle('st-on', i < lit);
  };

  /** Restart a marquee's transform animation after its copy changes. */
  const restartTicker = (ticker: HTMLElement, text: HTMLElement, alwaysRun: boolean) => {
    ticker.classList.remove('st-run');
    if (reduced) return;
    // Measure before the run class adds the gap spacing.
    const overflows = text.scrollWidth > ticker.clientWidth + 1;
    if (!alwaysRun && !overflows) return;
    // Continuous ticker: copies loop with a separator gap so the row always has text.
    const gap = 96;
    const width = Math.max(text.scrollWidth, 120);
    const speed = alwaysRun ? 70 : 55;
    ticker.style.setProperty('--st-gap', `${gap}px`);
    ticker.style.setProperty('--st-dur', `${Math.round((width + gap) / speed)}s`);
    void ticker.offsetWidth;
    ticker.classList.add('st-run');
  };

  const showLabel = (text: string) => {
    if (labelEl.textContent === text) return;
    labelEl.textContent = text;
    labelGhost.textContent = text;
    restartTicker(labelTicker, labelEl, false);
  };

  let tip = Math.floor(Math.random() * TIPS.length);
  const showTip = (text: string) => {
    const line = `▸ ${text}`;
    tipEl.textContent = line;
    tipGhost.textContent = line;
    restartTicker(tipTicker, tipEl, true);
  };
  showTip(TIPS[tip]);

  const tipTimer = setInterval(() => {
    tip = (tip + 1) % TIPS.length;
    showTip(TIPS[tip]);
  }, TIP_INTERVAL_MS);

  let finished = false;
  let lastPct = -1;
  let lastLabel = '';

  return {
    progress(loaded, total, label) {
      if (finished) return;
      if (label !== lastLabel) {
        lastLabel = label;
        showLabel(label);
      }
      if (total > 0) {
        const r = Math.min(1, loaded / total);
        const pct = Math.round(r * 100);
        leds.classList.remove('st-unknown');
        paintDots(Math.round(r * LED_COUNT));
        pctEl.textContent = `${pct}%`;
        detail.textContent = `${mb(loaded)} of ${mb(total)}`;
        leds.setAttribute('aria-valuenow', String(pct));
        if (pct !== lastPct && !reduced) {
          pctEl.classList.remove('st-flicker');
          void pctEl.offsetWidth;
          pctEl.classList.add('st-flicker');
        }
        lastPct = pct;
      } else {
        leds.classList.add('st-unknown');
        paintDots(Math.round(LED_COUNT * UNKNOWN_SHARE));
        pctEl.textContent = '';
        detail.textContent = loaded > 0 ? `${mb(loaded)} downloaded` : '';
        leds.removeAttribute('aria-valuenow');
        lastPct = -1;
      }
    },
    done() {
      if (finished) return;
      finished = true;
      clearInterval(tipTimer);
      root.classList.add('st-exit');
      setTimeout(() => {
        root.remove();
        style.remove();
      }, reduced ? 0 : EXIT_MS);
    },
  };
}
