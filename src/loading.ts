/**
 * The boot screen: a dark-glass panel over the page while the map downloads and decodes.
 * Self-contained — it creates its own markup and stylesheet and removes both on `done()`,
 * so index.html stays untouched.
 */

export interface LoadingScreen {
  /** Report download/decode progress; `total === 0` means the size is unknown (indeterminate bar). */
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
  'Compiling excuses for the next disengagement',
];

/** How long each tip stays up (ms). */
const TIP_INTERVAL_MS = 3400;
/** Fade-out length on completion (ms). */
const EXIT_MS = 360;

const STYLE = `
  #st-loading {
    position: fixed; inset: 0; z-index: 1000; display: grid; place-items: center;
    background: radial-gradient(120% 90% at 50% 0%, #16333a 0%, #0d1a1f 55%, #080f12 100%);
    font-family: system-ui, -apple-system, "Segoe UI", sans-serif; color: #eaf3f3;
    opacity: 1; transition: opacity ${EXIT_MS}ms ease; pointer-events: auto;
  }
  #st-loading.st-exit { opacity: 0; pointer-events: none; }
  #st-loading .st-panel {
    width: min(440px, 86vw); box-sizing: border-box; padding: 26px 28px 22px;
    background: rgba(10, 21, 25, 0.78); border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 16px; backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
    box-shadow: 0 18px 50px rgba(0, 0, 0, 0.45);
  }
  #st-loading .st-brand { display: flex; align-items: center; gap: 10px; }
  #st-loading .st-mark {
    width: 22px; height: 22px; border-radius: 7px; background: #123f46; border: 1px solid #1fb5a8;
    box-shadow: inset 0 0 0 3px #0b1c20, 0 0 14px rgba(31, 181, 168, 0.45); position: relative;
  }
  #st-loading .st-mark::after {
    content: ""; position: absolute; inset: 6px; border-radius: 50%; background: #1fb5a8;
  }
  #st-loading .st-word { font-size: 26px; font-weight: 800; letter-spacing: 0.02em; }
  #st-loading .st-word b { color: #1fb5a8; font-weight: 800; }
  #st-loading .st-sub { margin: 6px 0 22px; font-size: 12px; font-weight: 600; letter-spacing: 0.14em; text-transform: uppercase; color: #7fb3b0; }
  #st-loading .st-row { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
  #st-loading .st-label { font-size: 13px; font-weight: 600; color: #d1ece9; }
  #st-loading .st-pct { font-size: 13px; font-weight: 800; color: #1fb5a8; font-variant-numeric: tabular-nums; }
  #st-loading .st-track { position: relative; height: 8px; border-radius: 999px; background: rgba(255, 255, 255, 0.1); overflow: hidden; }
  #st-loading .st-fill {
    height: 100%; width: 0%; border-radius: 999px;
    background: linear-gradient(90deg, #157f78, #1fb5a8); box-shadow: 0 0 12px rgba(31, 181, 168, 0.55);
    transition: width 160ms ease;
  }
  #st-loading .st-track.st-unknown .st-fill { width: 34%; animation: st-slide 1.4s ease-in-out infinite; }
  #st-loading .st-detail { margin-top: 7px; font-size: 11px; color: #6f9b98; font-variant-numeric: tabular-nums; min-height: 14px; }
  #st-loading .st-tip { margin-top: 20px; padding-top: 14px; border-top: 1px solid rgba(255, 255, 255, 0.08); font-size: 13px; color: #9fd8d1; min-height: 20px; opacity: 1; transition: opacity 240ms ease; }
  #st-loading .st-tip::before { content: "›"; color: #1fb5a8; font-weight: 800; margin-right: 8px; }
  #st-loading .st-foot { margin-top: 14px; font-size: 10px; color: #52706f; }
  @keyframes st-slide { 0% { transform: translateX(-110%); } 100% { transform: translateX(330%); } }
  @media (prefers-reduced-motion: reduce) {
    #st-loading, #st-loading .st-tip, #st-loading .st-fill { transition: none; }
    #st-loading .st-track.st-unknown .st-fill { animation: none; width: 100%; opacity: 0.4; }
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
    <div class="st-panel" role="dialog" aria-label="Loading SeaTaxi">
      <div class="st-brand"><span class="st-mark"></span><span class="st-word">Sea<b>Taxi</b></span></div>
      <div class="st-sub">Robotaxi training · Seattle, WA</div>
      <div class="st-row">
        <span class="st-label" role="status" aria-live="polite">Connecting to dispatch</span>
        <span class="st-pct"></span>
      </div>
      <div class="st-track" role="progressbar" aria-valuemin="0" aria-valuemax="100"><div class="st-fill"></div></div>
      <div class="st-detail"></div>
      <div class="st-tip"></div>
      <div class="st-foot">© OpenStreetMap contributors (ODbL) · Elevation: USGS 3DEP</div>
    </div>`;
  document.head.append(style);
  document.body.append(root);

  const labelEl = root.querySelector<HTMLElement>('.st-label')!;
  const pctEl = root.querySelector<HTMLElement>('.st-pct')!;
  const track = root.querySelector<HTMLElement>('.st-track')!;
  const fill = root.querySelector<HTMLElement>('.st-fill')!;
  const detail = root.querySelector<HTMLElement>('.st-detail')!;
  const tipEl = root.querySelector<HTMLElement>('.st-tip')!;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  let tip = Math.floor(Math.random() * TIPS.length);
  tipEl.textContent = TIPS[tip];
  const tipTimer = setInterval(() => {
    tip = (tip + 1) % TIPS.length;
    if (reduced) {
      tipEl.textContent = TIPS[tip];
      return;
    }
    tipEl.style.opacity = '0';
    setTimeout(() => {
      tipEl.textContent = TIPS[tip];
      tipEl.style.opacity = '1';
    }, 250);
  }, TIP_INTERVAL_MS);

  let finished = false;
  return {
    progress(loaded, total, label) {
      if (finished) return;
      labelEl.textContent = label;
      if (total > 0) {
        const r = Math.min(1, loaded / total);
        track.classList.remove('st-unknown');
        fill.style.width = `${(r * 100).toFixed(1)}%`;
        pctEl.textContent = `${Math.round(r * 100)}%`;
        detail.textContent = `${mb(loaded)} of ${mb(total)}`;
        track.setAttribute('aria-valuenow', String(Math.round(r * 100)));
      } else {
        track.classList.add('st-unknown');
        pctEl.textContent = '';
        detail.textContent = loaded > 0 ? `${mb(loaded)} downloaded` : '';
        track.removeAttribute('aria-valuenow');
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
