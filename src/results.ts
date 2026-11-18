/**
 * The end-of-shift results screen: a thermal receipt — "SHIFT STATEMENT" — printed by the taxi
 * meter. It feeds up out of the printer in steps, counts the money up row by row, then slams a
 * rubber-stamp tier on the paper. Self-contained: it creates its own overlay, its own stylesheet,
 * and owns nothing else on the page.
 */
import './fonts';

export interface ShiftStats {
  slotId: 'mon' | 'sat' | 'fri' | 'sun';
  /** e.g. 'Friday night, Capitol Hill'. */
  slotLabel: string;
  rides: number;
  earnings: number;
  fares: number;
  tips: number;
  bounties: number;
  edgeCases: number;
  bestStreak: number;
  kept: number;
  incidents: number;
  incidentData: number;
  /** Average stars, 1..5, or null when no rider rated the shift. */
  rating: number | null;
  autonomy: { before: number; after: number; memos: string[] } | null;
}

type SlotId = ShiftStats['slotId'];

interface BestRecord {
  earnings: number;
  bestStreak: number;
  rides: number;
}

/** Per-slot records plus the best shift across every slot. */
type Bests = { [K in SlotId]?: BestRecord } & { overall?: BestRecord };

type TierId = 'platinum' | 'gold' | 'silver' | 'bronze' | 'probation' | 'deactivated';

interface Tier {
  label: string;
  blurb: string;
}

interface Counter {
  el: HTMLElement;
  tag: HTMLElement | null;
  target: number;
  money: boolean;
  tagged: boolean;
  done: boolean;
  last: string;
}

const SLOT_IDS: SlotId[] = ['mon', 'sat', 'fri', 'sun'];
const BESTS_KEY = 'seataxi.bests';
const REDUCED_QUERY = '(prefers-reduced-motion: reduce)';

/** Earnings thresholds for the contractor tiers, in dollars. */
const PLATINUM_EARNINGS = 160;
const GOLD_EARNINGS = 110;
const SILVER_EARNINGS = 70;
const BRONZE_EARNINGS = 35;
/** Platinum needs this average rating; below the floor the account is deactivated. */
const PLATINUM_RATING = 4.6;
const DEACTIVATED_RATING = 2.5;

/** Each counted row runs for this long (ms); rows run back to back. */
const COUNT_MS = 540;
/** Delay before the first row counts (ms). */
const COUNT_DELAY_MS = 90;
/** The tier stamp lands after the total; keep COUNT_DELAY_MS + 5 * COUNT_MS + SLAM_MS under 3500. */
const SLAM_MS = 420;
/** Enter is ignored for this long after opening, so a key held from driving cannot skip the count-up. */
const ENTER_ARM_MS = 600;

const TIERS: Record<TierId, Tier> = {
  platinum: { label: 'Platinum Partner', blurb: 'Congratulations. Your bonus is a badge.' },
  gold: { label: 'Gold Contractor', blurb: 'Gold comes with priority support: a form that answers with a form.' },
  silver: { label: 'Silver', blurb: 'Dependable, replaceable and on time. SeaTaxi has filed you under "coverage".' },
  bronze: { label: 'Bronze', blurb: 'You qualified for a certificate. It is a PDF. It says "participant".' },
  probation: { label: 'Probation', blurb: 'Your metrics were flagged as human-shaped. A training module has been assigned to you.' },
  deactivated: { label: 'Deactivated', blurb: 'Your account is under review. The review is automated.' },
};

const EMPTY_BEST: BestRecord = { earnings: 0, bestStreak: 0, rides: 0 };

/** Earnings decide the tier, but a rating below the floor ends your contract regardless. */
function tierFor(earnings: number, rating: number | null): TierId {
  if (earnings <= 0 || (rating !== null && rating < DEACTIVATED_RATING)) return 'deactivated';
  if (earnings >= PLATINUM_EARNINGS && rating !== null && rating >= PLATINUM_RATING) return 'platinum';
  if (earnings >= GOLD_EARNINGS) return 'gold';
  if (earnings >= SILVER_EARNINGS) return 'silver';
  if (earnings >= BRONZE_EARNINGS) return 'bronze';
  return 'probation';
}

const positive = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

const asRecord = (v: unknown): BestRecord => {
  const r = (v ?? {}) as Partial<BestRecord>;
  return { earnings: positive(r.earnings), bestStreak: positive(r.bestStreak), rides: positive(r.rides) };
};

function loadBests(): Bests {
  try {
    const raw = localStorage.getItem(BESTS_KEY);
    if (!raw) return {};
    const data = JSON.parse(raw) as Record<string, unknown>;
    if (!data || typeof data !== 'object') return {};
    const bests: Bests = {};
    for (const id of SLOT_IDS) if (id in data) bests[id] = asRecord(data[id]);
    if ('overall' in data) bests.overall = asRecord(data.overall);
    return bests;
  } catch {
    return {};
  }
}

function saveBests(bests: Bests) {
  try {
    localStorage.setItem(BESTS_KEY, JSON.stringify(bests));
  } catch {
    // Storage can be unavailable (private mode): a missing record is not worth breaking the shift over.
  }
}

const money = (v: number) => `$${v.toFixed(2)}`;

/** Speckle multiply overlay that roughens the stamp like uneven ink on cheap thermal paper. */
const INK_NOISE = "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='3' stitchTiles='stitch'/%3E%3CfeColorMatrix type='saturate' values='0'/%3E%3C/filter%3E%3Crect width='140' height='140' filter='url(%23n)'/%3E%3C/svg%3E\")";

const STYLE = `
  #st-results {
    position: fixed; inset: 0; z-index: 900; display: grid; place-items: center;
    box-sizing: border-box; padding: 16px; pointer-events: auto;
    background: radial-gradient(120% 82% at 50% 44%, rgba(4, 6, 8, 0.44) 0%, rgba(3, 4, 6, 0.82) 100%);
    font-family: 'IBM Plex Mono', ui-monospace, monospace; color: #222;
    animation: st-results-in 170ms ease both;
  }
  #st-results[hidden] { display: none; }
  #st-results [hidden] { display: none !important; }
  #st-results .st-card {
    display: flex; flex-direction: column; box-sizing: border-box;
    zoom: var(--ui, 1);
    width: min(clamp(360px, 34vw, 560px), calc((100vw - 32px) / var(--ui, 1)));
    max-height: min(820px, calc((100dvh - 32px) / var(--ui, 1)));
    background: #101013; border-radius: 10px; overflow: hidden;
    box-shadow: 0 1px 0 rgba(255, 255, 255, 0.12), 0 26px 70px rgba(0, 0, 0, 0.66), 0 0 0 2px #000;
    animation: st-card-in 260ms cubic-bezier(0.2, 0.9, 0.3, 1) both;
  }

  /* The meter housing the paper is printed from. */
  #st-results .st-meter {
    position: relative; flex: 0 0 auto; display: flex; align-items: center; gap: 8px;
    padding: 8px 13px 9px;
    background: linear-gradient(180deg, #36363d 0%, #1c1c20 42%, #0d0d10 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18), inset 0 -3px 6px rgba(0, 0, 0, 0.7);
    font-family: 'Doto', monospace; font-weight: 900; font-size: 11px; line-height: 1;
    letter-spacing: 0.05em; text-transform: uppercase; color: #ffb000;
    text-shadow: 0 0 8px rgba(255, 138, 0, 0.55);
  }
  #st-results .st-meter-led {
    width: 7px; height: 7px; border-radius: 50%; background: #43ff7a;
    box-shadow: 0 0 7px rgba(67, 255, 122, 0.9);
    animation: st-led 210ms steps(2, end) 5 both;
  }
  #st-results .st-meter-word { margin-right: auto; }
  #st-results .st-meter-side { color: #ffb000; opacity: 0.62; font-weight: 700; font-size: 9px; }

  /* Stage: dark printer throat. Clips the paper while it feeds in. */
  #st-results .st-stage {
    position: relative; display: flex; flex: 1 1 auto; min-height: 0;
    padding: 12px 0; box-sizing: border-box; overflow: hidden;
    background: linear-gradient(180deg, #060607 0%, #0c0c0e 100%);
  }

  /* The receipt itself. */
  #st-results .st-paper {
    --tear: 11px;
    position: relative; display: flex; flex-direction: column;
    flex: 1 1 auto; min-width: 0; min-height: 0;
    color: #222; background-color: #fbfaf5;
    background-image:
      radial-gradient(140% 55% at 50% 0%, rgba(255, 255, 255, 0.7) 0%, rgba(255, 255, 255, 0) 60%),
      repeating-linear-gradient(0deg, rgba(34, 34, 34, 0.02) 0 1px, transparent 1px 5px);
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.5);
    animation: st-feed 820ms steps(8, end) both;
  }
  #st-results .st-paper::before, #st-results .st-paper::after {
    content: ""; position: absolute; left: 0; right: 0; height: var(--tear);
    background-size: calc(var(--tear) * 2) 100%; background-repeat: repeat-x;
    pointer-events: none; z-index: 3;
  }
  #st-results .st-paper::before {
    bottom: 100%;
    background-image: conic-gradient(from 315deg at 50% 100%, #fbfaf5 90deg, transparent 0);
  }
  #st-results .st-paper::after {
    top: 100%;
    background-image: conic-gradient(from 135deg at 50% 0%, #fbfaf5 90deg, transparent 0);
  }

  /* Specimen's back. Scrolls when the shift prints more than the screen shows. */
  #st-results .st-body {
    flex: 1 1 auto; min-height: 0; padding: 15px 17px 12px;
    overflow-y: auto; overflow-x: hidden;
    scrollbar-width: thin; scrollbar-color: #c6c0af transparent;
  }
  #st-results .st-body::-webkit-scrollbar { width: 6px; }
  #st-results .st-body::-webkit-scrollbar-track { background: transparent; }
  #st-results .st-body::-webkit-scrollbar-thumb { background: #cfc9b9; border-radius: 3px; }

  #st-results .st-head { padding-bottom: 8px; border-bottom: 2px dashed rgba(34, 34, 34, 0.3); }
  #st-results .st-head-top { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
  #st-results .st-title {
    margin: 0; font-size: 15px; font-weight: 700; line-height: 1.1;
    letter-spacing: 0.02em; text-transform: uppercase;
  }
  #st-results .st-head-no { flex: 0 0 auto; font-size: 9px; font-weight: 500; letter-spacing: 0.08em; color: #7d776a; }
  #st-results .st-slot { margin: 5px 0 0; font-size: 11.5px; font-weight: 500; line-height: 1.35; color: #3b362c; }
  #st-results .st-head-meta {
    margin: 6px 0 0; font-size: 9px; font-weight: 500; letter-spacing: 0.09em;
    text-transform: uppercase; color: #7d776a;
  }

  #st-results .st-rows { margin-top: 11px; }
  #st-results .st-row {
    display: flex; align-items: flex-end; min-height: 22px;
    font-size: 12.5px; line-height: 1.5;
  }
  #st-results .st-key { flex: 0 0 auto; font-weight: 500; color: #2b2721; white-space: nowrap; }
  #st-results .st-key small {
    margin-left: 4px; color: #7d776a; font-size: 9px; font-weight: 500;
    letter-spacing: 0.03em; text-transform: uppercase; white-space: nowrap;
  }
  #st-results .st-lead {
    flex: 1 1 auto; min-width: 10px; margin: 0 7px 4px;
    border-bottom: 2px dotted rgba(34, 34, 34, 0.32);
  }
  #st-results .st-val {
    flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: flex-end;
    font-weight: 700; font-variant-numeric: tabular-nums;
  }
  #st-results .st-num { font-style: normal; font-variant-numeric: tabular-nums; }
  #st-results .st-note {
    margin: 5px 0 0; font-size: 9px; font-weight: 500; letter-spacing: 0.03em;
    text-transform: uppercase; color: #7d776a; text-align: right;
    font-variant-numeric: tabular-nums;
  }

  #st-results .st-total {
    display: flex; align-items: flex-end; justify-content: space-between; gap: 6px;
    margin-top: 10px; padding-top: 8px; border-top: 3px double #222;
  }
  #st-results .st-total-key {
    font-size: 11px; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase;
  }
  #st-results .st-total-val {
    display: inline-flex; align-items: center; justify-content: flex-end;
    font-size: 30px; font-weight: 700; line-height: 1;
    letter-spacing: -0.02em; font-variant-numeric: tabular-nums;
  }
  #st-results .st-best {
    min-height: 14px; margin: 6px 0 0; font-size: 9px; font-weight: 700;
    letter-spacing: 0.06em; text-transform: uppercase; color: #7d776a;
    text-align: right; font-variant-numeric: tabular-nums; opacity: 0;
    transition: opacity 200ms ease;
  }
  #st-results .st-best.on { opacity: 1; }

  /* NEW BEST: a little arcade sticker peeled onto the receipt. */
  #st-results .st-tag {
    display: inline-block; margin-left: 7px; padding: 2px 6px 1px;
    font-family: 'Rubik', sans-serif; font-style: italic; font-weight: 900;
    font-size: 10px; line-height: 1.2; letter-spacing: 0.01em;
    text-transform: uppercase;
    color: #0b0b0d; background: #ffe400;
    border: 2px solid #0b0b0d; border-radius: 4px; box-shadow: 2px 2px 0 #0b0b0d;
    transform: rotate(-7deg) scale(1.55); opacity: 0; pointer-events: none;
    transition: opacity 120ms ease;
  }
  #st-results .st-tag.on {
    opacity: 1; animation: st-sticker 340ms cubic-bezier(0.22, 1.3, 0.36, 1) both;
  }

  /* The tier: a rubber stamp slammed on the paper. */
  #st-results .st-tier-slot { padding: 15px 0 3px; overflow: hidden; }
  #st-results .st-tier {
    --stamp: #b07a00;
    position: relative; display: flex; flex-direction: column; align-items: center; gap: 3px;
    width: fit-content; max-width: 92%; margin: 0 auto; box-sizing: border-box;
    padding: 8px 16px 9px;
    border: 4px solid var(--stamp); border-radius: 7px;
    box-shadow: inset 0 0 0 2px #fbfaf5, inset 0 0 0 3.5px var(--stamp);
    color: var(--stamp); text-align: center; text-transform: uppercase;
    font-family: 'Rubik', sans-serif; font-style: italic; font-weight: 900;
    opacity: 0; transform: rotate(-10deg) scale(1.85); transform-origin: 50% 55%;
    mix-blend-mode: multiply;
  }
  #st-results .st-tier::after {
    content: ""; position: absolute; inset: -3px; pointer-events: none;
    background-image: ${INK_NOISE}; background-size: 120px 120px;
    opacity: 0.22; mix-blend-mode: multiply; border-radius: 5px;
  }
  #st-results .st-tier[data-tier="platinum"] { --stamp: #0f6b4a; }
  #st-results .st-tier[data-tier="gold"] { --stamp: #a97600; }
  #st-results .st-tier[data-tier="silver"] { --stamp: #5b6b78; }
  #st-results .st-tier[data-tier="bronze"] { --stamp: #9a5327; }
  #st-results .st-tier[data-tier="probation"] { --stamp: #b8530f; }
  #st-results .st-tier[data-tier="deactivated"] { --stamp: #c40000; }
  #st-results .st-tier.st-shown { opacity: 1; transform: rotate(-4deg); }
  #st-results .st-tier.st-slam { animation: st-slam ${SLAM_MS}ms cubic-bezier(0.2, 0.85, 0.25, 1.15) both; }
  #st-results .st-tier-name {
    font-size: 22px; font-style: italic; font-weight: 900; line-height: 1.02;
    letter-spacing: -0.01em; color: var(--stamp);
    -webkit-text-stroke: 2px currentColor;
  }
  #st-results .st-tier-blurb {
    max-width: 44ch; color: var(--stamp); opacity: 0.82;
    font-family: 'IBM Plex Mono', monospace; font-style: normal; font-weight: 500;
    font-size: 10px; line-height: 1.35; text-transform: none;
  }

  #st-results .st-settle {
    margin-top: 12px; padding-top: 9px; border-top: 2px dashed rgba(34, 34, 34, 0.3);
  }
  #st-results .st-kept, #st-results .st-incidents {
    margin: 0; font-size: 10.5px; line-height: 1.5; color: #3b362c;
    font-variant-numeric: tabular-nums;
  }
  #st-results .st-incidents { color: #8a3b12; }
  #st-results .st-rating {
    display: flex; align-items: center; gap: 7px; margin-top: 6px;
    font-size: 10.5px; color: #3b362c; font-variant-numeric: tabular-nums;
  }
  #st-results .st-rating::before {
    content: "Rating"; font-size: 9px; font-weight: 700; letter-spacing: 0.04em;
    text-transform: uppercase; color: #222;
  }
  #st-results .st-stars {
    position: relative; display: inline-block; font-size: 12px; letter-spacing: 1px;
    line-height: 1; color: rgba(34, 34, 34, 0.24); white-space: nowrap;
  }
  #st-results .st-stars-base::before, #st-results .st-stars-fill::before { content: "★★★★★"; }
  #st-results .st-stars-fill {
    position: absolute; inset: 0; width: 0%; overflow: hidden; color: #b07a00; white-space: nowrap;
  }

  #st-results .st-auto { margin-top: 12px; padding-top: 9px; border-top: 2px dashed rgba(34, 34, 34, 0.3); }
  #st-results .st-auto-line {
    margin: 0; font-size: 9.5px; font-weight: 700; letter-spacing: 0.03em;
    text-transform: uppercase; color: #222; font-variant-numeric: tabular-nums;
  }
  #st-results .st-auto-num { color: #b8530f; }
  #st-results .st-auto-delta {
    display: block; margin-top: 2px; font-size: 9px; font-weight: 500;
    letter-spacing: 0.02em; text-transform: none; color: #7d776a;
  }
  #st-results .st-memos {
    display: flex; flex-direction: column; gap: 5px; margin: 7px 0 0; padding: 0; list-style: none;
  }
  #st-results .st-memos li {
    padding: 5px 8px 5px 9px; border-left: 3px solid #c9c3b2;
    background: rgba(34, 34, 34, 0.04);
    font-size: 10px; line-height: 1.45; color: #4a453a;
  }
  #st-results .st-memos li::before {
    content: "MEMO: "; font-weight: 700; color: #222; letter-spacing: 0.02em;
  }

  #st-results .st-barcode {
    height: 30px; margin: 14px 0 0; opacity: 0.82;
    background-image: repeating-linear-gradient(90deg,
      #222 0 2px, transparent 2px 4px, #222 4px 6px, transparent 6px 9px,
      #222 9px 11px, transparent 11px 14px, #222 14px 15px, transparent 15px 19px);
  }
  #st-results .st-fine {
    margin: 5px 0 0; font-size: 8px; font-weight: 500; letter-spacing: 0.07em;
    text-transform: uppercase; color: #7d776a; text-align: center;
  }

  /* Arcade controls in the meter housing, not on the paper. */
  #st-results .st-actions {
    flex: 0 0 auto; display: flex; gap: 10px;
    padding: 11px 12px 15px;
    background: linear-gradient(180deg, #1d1d21 0%, #101013 55%, #08080a 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1);
  }
  #st-results .st-actions button {
    box-sizing: border-box; min-height: 50px; padding: 7px 10px;
    border-radius: 8px; cursor: pointer;
    font-family: 'Rubik', sans-serif; font-style: italic; font-weight: 900;
    letter-spacing: 0.01em; text-transform: uppercase; line-height: 1.05;
    text-wrap: balance;
    transition: transform 90ms ease, box-shadow 90ms ease, filter 120ms ease;
  }
  #st-results .st-primary {
    flex: 1.4 1 0; font-size: 16px; color: #14130f; background: #ffe400;
    border: 4px solid #0b0b0d;
    box-shadow: 0 5px 0 #0b0b0d, 0 9px 16px rgba(0, 0, 0, 0.5);
    text-shadow: 0 1px 0 rgba(255, 255, 255, 0.5);
  }
  #st-results .st-primary:hover { filter: brightness(1.06); }
  #st-results .st-primary:active {
    transform: translateY(4px);
    box-shadow: 0 1px 0 #0b0b0d, 0 3px 8px rgba(0, 0, 0, 0.5);
  }
  #st-results .st-secondary {
    flex: 1 1 0; font-size: 13px; color: #efece3; background: #232327;
    border: 4px solid #0b0b0d;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14), 0 5px 0 #0b0b0d;
  }
  #st-results .st-secondary:hover { background: #2c2c31; }
  #st-results .st-secondary:active { transform: translateY(4px); box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14), 0 1px 0 #0b0b0d; }
  #st-results .st-actions button:focus-visible { outline: 3px solid #ffb000; outline-offset: 3px; }

  @keyframes st-results-in { from { opacity: 0; } to { opacity: 1; } }
  @keyframes st-card-in { from { opacity: 0; transform: translateY(10px) scale(0.99); } to { opacity: 1; transform: none; } }
  @keyframes st-feed { from { transform: translateY(calc(100% + 2px)); } to { transform: translateY(0); } }
  @keyframes st-led { 0% { opacity: 1; } 50% { opacity: 0.2; } 100% { opacity: 1; } }
  @keyframes st-sticker {
    0% { opacity: 0; transform: rotate(-17deg) scale(1.75); }
    55% { opacity: 1; transform: rotate(-4deg) scale(0.92); }
    100% { opacity: 1; transform: rotate(-7deg) scale(1); }
  }
  @keyframes st-slam {
    0% { opacity: 0; transform: rotate(-11deg) scale(1.85); }
    38% { opacity: 1; transform: rotate(-3.2deg) scale(0.93); }
    56% { transform: rotate(-4.6deg) scale(1.05); }
    72% { transform: rotate(-3.7deg) scale(0.99) translateX(1px); }
    84% { transform: rotate(-4.2deg) translateX(-1px); }
    100% { opacity: 1; transform: rotate(-4deg); }
  }

  @media (max-height: 640px) {
    #st-results { padding: 10px; }
    #st-results .st-stage { padding: 9px 0; }
    #st-results .st-body { padding: 12px 14px 9px; }
    #st-results .st-title { font-size: 13.5px; }
    #st-results .st-slot { font-size: 10.5px; }
    #st-results .st-row { font-size: 11.5px; min-height: 19px; }
    #st-results .st-total-val { font-size: 25px; }
    #st-results .st-tier-slot { padding: 11px 0 2px; }
    #st-results .st-tier { padding: 6px 12px 7px; }
    #st-results .st-tier-name { font-size: 18px; }
    #st-results .st-tier-blurb { font-size: 9px; }
    #st-results .st-actions { padding: 8px 10px 12px; gap: 8px; }
    #st-results .st-actions button { min-height: 44px; }
    #st-results .st-primary { font-size: 13px; }
    #st-results .st-secondary { font-size: 11.5px; }
    #st-results .st-barcode { height: 24px; margin-top: 10px; }
  }
  @media (max-width: 380px) {
    #st-results .st-actions { flex-direction: column; }
  }
  @media (prefers-reduced-motion: reduce) {
    #st-results, #st-results .st-card, #st-results .st-paper,
    #st-results .st-meter-led, #st-results .st-tier { animation: none; }
    #st-results .st-tier, #st-results .st-tier.st-slam { opacity: 1; transform: rotate(-4deg); }
    #st-results .st-tag { transition: none; }
    #st-results .st-tag.on { animation: none; transform: rotate(-7deg); }
    #st-results .st-best { transition: none; }
  }
`;

export class ResultsScreen {
  /** The screen that owns the keyboard. There is one in play; showing another takes the keys. */
  private static active: ResultsScreen | null = null;

  /** 'One more shift': start the next slot. */
  onRestart?: () => void;
  /** 'Free drive': dismiss without a new shift. */
  onClose?: () => void;

  private readonly root: HTMLDivElement;
  private readonly style: HTMLStyleElement;
  private readonly bodyEl: HTMLElement;
  private readonly slotEl: HTMLElement;
  private readonly keptEl: HTMLElement;
  private readonly incidentsEl: HTMLElement;
  private readonly edgeNote: HTMLElement;
  private readonly bestLine: HTMLElement;
  private readonly starsEl: HTMLElement;
  private readonly starsFill: HTMLElement;
  private readonly ratingText: HTMLElement;
  private readonly autoEl: HTMLElement;
  private readonly autoNum: HTMLElement;
  private readonly autoDelta: HTMLElement;
  private readonly memoList: HTMLUListElement;
  private readonly tierEl: HTMLElement;
  private readonly tierName: HTMLElement;
  private readonly tierBlurb: HTMLElement;
  private readonly primary: HTMLButtonElement;
  private readonly secondary: HTMLButtonElement;
  private readonly counters: Counter[];

  private visible = false;
  private reduced = false;
  private openedAt = 0;
  private startAt = 0;
  private raf = 0;
  private totalTagged = false;
  private bestBar = 0;

  constructor() {
    this.style = document.createElement('style');
    this.style.id = 'st-results-style';
    this.style.textContent = STYLE;

    this.root = document.createElement('div');
    this.root.id = 'st-results';
    this.root.hidden = true;
    this.root.innerHTML = `
      <section class="st-card" role="dialog" aria-modal="true" aria-labelledby="st-results-title">
        <div class="st-meter" aria-hidden="true">
          <span class="st-meter-led"></span>
          <span class="st-meter-word">SeaTaxi meter</span>
          <span class="st-meter-side">No. 0042 · printing</span>
        </div>
        <div class="st-stage">
          <div class="st-paper">
            <div class="st-body">
              <header class="st-head">
                <div class="st-head-top">
                  <h2 class="st-title" id="st-results-title">Shift statement</h2>
                  <span class="st-head-no">No. 0042</span>
                </div>
                <p class="st-slot"></p>
                <p class="st-head-meta">King County, WA · driver contractor copy</p>
              </header>
              <div class="st-rows">
                <div class="st-row">
                  <span class="st-key">Rides</span>
                  <span class="st-lead"></span>
                  <span class="st-val"><b class="st-num" data-row="rides">0</b><i class="st-tag" data-tag="rides">New best</i></span>
                </div>
                <div class="st-row">
                  <span class="st-key">Fares <small>your cut</small></span>
                  <span class="st-lead"></span>
                  <span class="st-val st-money"><b class="st-num" data-row="fares">$0.00</b></span>
                </div>
                <div class="st-row">
                  <span class="st-key">Tips</span>
                  <span class="st-lead"></span>
                  <span class="st-val st-money"><b class="st-num" data-row="tips">$0.00</b></span>
                </div>
                <div class="st-row">
                  <span class="st-key">Edge-case bounties</span>
                  <span class="st-lead"></span>
                  <span class="st-val st-money"><b class="st-num" data-row="bounties">$0.00</b><i class="st-tag" data-tag="bounties">New best</i></span>
                </div>
                <p class="st-note"></p>
                <div class="st-total">
                  <span class="st-total-key">Shift total</span>
                  <span class="st-total-val"><b class="st-num" data-row="total">$0.00</b><i class="st-tag" data-tag="total">New best</i></span>
                </div>
                <p class="st-best" aria-live="polite"></p>
              </div>
              <div class="st-tier-slot">
                <div class="st-tier" data-tier="probation" aria-live="polite">
                  <span class="st-tier-name"></span>
                  <span class="st-tier-blurb"></span>
                </div>
              </div>
              <div class="st-settle">
                <p class="st-kept"></p>
                <p class="st-incidents" hidden></p>
                <div class="st-rating">
                  <span class="st-stars" aria-hidden="true"><span class="st-stars-base"></span><span class="st-stars-fill"></span></span>
                  <span class="st-rating-text"></span>
                </div>
              </div>
              <div class="st-auto" hidden>
                <p class="st-auto-line">SeaTaxi autonomy <b class="st-auto-num"></b> <span class="st-auto-delta"></span></p>
                <ul class="st-memos"></ul>
              </div>
              <div class="st-barcode" aria-hidden="true"></div>
              <p class="st-fine" aria-hidden="true">Thank you for driving · keep this statement</p>
            </div>
          </div>
        </div>
        <div class="st-actions">
          <button class="st-primary" type="button" aria-keyshortcuts="Enter">One more shift · Enter</button>
          <button class="st-secondary" type="button" aria-keyshortcuts="Escape">Free drive · Esc</button>
        </div>
      </section>`;

    const q = <T extends HTMLElement>(selector: string) => {
      const el = this.root.querySelector<T>(selector);
      if (!el) throw new Error(`results: missing ${selector}`);
      return el;
    };
    this.bodyEl = q('.st-body');
    this.slotEl = q('.st-slot');
    this.keptEl = q('.st-kept');
    this.incidentsEl = q('.st-incidents');
    this.edgeNote = q('.st-note');
    this.bestLine = q('.st-best');
    this.starsEl = q('.st-stars');
    this.starsFill = q('.st-stars-fill');
    this.ratingText = q('.st-rating-text');
    this.autoEl = q('.st-auto');
    this.autoNum = q('.st-auto-num');
    this.autoDelta = q('.st-auto-delta');
    this.memoList = q<HTMLUListElement>('.st-memos');
    this.tierEl = q('.st-tier');
    this.tierName = q('.st-tier-name');
    this.tierBlurb = q('.st-tier-blurb');
    this.primary = q<HTMLButtonElement>('.st-primary');
    this.secondary = q<HTMLButtonElement>('.st-secondary');

    this.counters = [
      this.counter('rides', false),
      this.counter('fares', true),
      this.counter('tips', true),
      this.counter('bounties', true),
      this.counter('total', true),
    ];

    this.primary.addEventListener('click', this.restart);
    this.secondary.addEventListener('click', this.close);

    document.head.append(this.style);
    document.body.append(this.root);
  }

  get open(): boolean {
    return this.visible;
  }

  show(stats: ShiftStats) {
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    this.reduced = matchMedia(REDUCED_QUERY).matches;

    const bests = loadBests();
    const slotBest = bests[stats.slotId] ?? EMPTY_BEST;
    const overallBest = bests.overall ?? EMPTY_BEST;
    this.totalTagged = stats.earnings > slotBest.earnings && stats.earnings > 0;
    this.bestBar = slotBest.earnings > 0 ? slotBest.earnings : overallBest.earnings;

    saveBests({
      ...bests,
      [stats.slotId]: {
        earnings: Math.max(slotBest.earnings, stats.earnings),
        bestStreak: Math.max(slotBest.bestStreak, stats.bestStreak),
        rides: Math.max(slotBest.rides, stats.rides),
      },
      overall: {
        earnings: Math.max(overallBest.earnings, stats.earnings),
        bestStreak: Math.max(overallBest.bestStreak, stats.bestStreak),
        rides: Math.max(overallBest.rides, stats.rides),
      },
    });

    this.slotEl.textContent = stats.slotLabel;
    this.keptEl.textContent = `SeaTaxi kept ${money(stats.kept)}`;
    this.incidentsEl.hidden = stats.incidents <= 0;
    this.incidentsEl.textContent = stats.incidents > 0
      ? `SeaTaxi sold ${stats.incidents} incident report${stats.incidents === 1 ? '' : 's'} for ${money(stats.incidentData)}`
      : '';
    this.edgeNote.textContent = `${stats.edgeCases} edge case${stats.edgeCases === 1 ? '' : 's'} · best streak ×${stats.bestStreak}`;
    this.renderRating(stats.rating);
    this.renderAutonomy(stats.autonomy);
    this.renderTier(tierFor(stats.earnings, stats.rating));

    const targets = [stats.rides, stats.fares, stats.tips, stats.bounties, stats.earnings];
    const tags = [
      stats.rides > slotBest.rides && stats.rides > 0,
      false,
      false,
      stats.bestStreak > slotBest.bestStreak && stats.bestStreak > 1,
      this.totalTagged,
    ];
    for (let i = 0; i < this.counters.length; i++) {
      const c = this.counters[i];
      c.target = targets[i];
      c.tagged = tags[i];
      c.done = false;
      c.last = '';
      c.el.textContent = c.money ? '$0.00' : '0';
      c.tag?.classList.remove('on');
    }
    this.bestLine.textContent = '';
    this.bestLine.classList.remove('on');

    this.root.hidden = false;
    this.visible = true;
    this.bodyEl.scrollTop = 0;
    ResultsScreen.active = this;
    this.openedAt = performance.now();
    this.startAt = this.openedAt + COUNT_DELAY_MS;
    this.primary.focus({ preventScroll: true });

    if (this.reduced) this.settle();
    else this.raf = requestAnimationFrame(this.tick);
  }

  hide() {
    if (!this.visible) return;
    this.visible = false;
    if (ResultsScreen.active === this) ResultsScreen.active = null;
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    this.root.hidden = true;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && this.root.contains(focused)) focused.blur();
  }

  private counter(key: string, isMoney: boolean): Counter {
    const el = this.root.querySelector<HTMLElement>(`[data-row="${key}"]`);
    if (!el) throw new Error(`results: missing row ${key}`);
    return {
      el,
      tag: this.root.querySelector<HTMLElement>(`[data-tag="${key}"]`),
      target: 0,
      money: isMoney,
      tagged: false,
      done: false,
      last: '',
    };
  }

  private write(c: Counter, value: number) {
    const text = c.money ? money(value) : String(Math.round(value));
    if (text === c.last) return;
    c.last = text;
    c.el.textContent = text;
  }

  private tick = () => {
    const t = performance.now() - this.startAt;
    const end = COUNT_MS * this.counters.length;
    if (t >= end) {
      this.raf = 0;
      this.settle();
      return;
    }
    if (t >= 0) {
      for (let i = 0; i < this.counters.length; i++) {
        const c = this.counters[i];
        const p = (t - i * COUNT_MS) / COUNT_MS;
        if (p <= 0) continue;
        if (p >= 1) {
          if (c.done) continue;
          c.done = true;
          this.write(c, c.target);
          if (c.tagged) c.tag?.classList.add('on');
        } else {
          this.write(c, c.target * (1 - (1 - p) ** 3));
        }
      }
    }
    this.raf = requestAnimationFrame(this.tick);
  };

  /** Final values, best tags, and the tier stamp. Also the whole screen when motion is reduced. */
  private settle() {
    for (const c of this.counters) {
      c.done = true;
      this.write(c, c.target);
      if (c.tagged) c.tag?.classList.add('on');
    }
    if (this.totalTagged) {
      this.bestLine.classList.remove('on');
    } else {
      this.bestLine.textContent = `Prior best ${money(this.bestBar)}`;
      this.bestLine.classList.add('on');
    }
    this.tierEl.classList.remove('st-slam', 'st-shown');
    this.tierEl.classList.add(this.reduced ? 'st-shown' : 'st-slam');
  }

  private renderRating(rating: number | null) {
    this.starsEl.hidden = rating == null;
    if (rating == null) {
      this.ratingText.textContent = 'No rated rides';
      this.starsFill.style.width = '0%';
      return;
    }
    const stars = Math.min(5, Math.max(0, rating));
    this.starsFill.style.width = `${(stars / 5) * 100}%`;
    this.ratingText.textContent = `${rating.toFixed(2)} average`;
  }

  private renderAutonomy(autonomy: ShiftStats['autonomy']) {
    this.autoEl.hidden = !autonomy;
    if (!autonomy) return;
    this.autoNum.textContent = `${autonomy.before.toFixed(2)}% → ${autonomy.after.toFixed(2)}%`;
    this.autoDelta.textContent = `(+${(autonomy.after - autonomy.before).toFixed(2)} from your data)`;
    this.memoList.replaceChildren(...autonomy.memos.map((memo) => {
      const li = document.createElement('li');
      li.textContent = memo;
      return li;
    }));
  }

  private renderTier(tier: TierId) {
    const t = TIERS[tier];
    this.tierEl.dataset.tier = tier;
    this.tierEl.classList.remove('st-slam', 'st-shown');
    this.tierName.textContent = t.label;
    this.tierBlurb.textContent = t.blurb;
  }

  private readonly restart = () => {
    this.hide();
    this.onRestart?.();
  };

  private readonly close = () => {
    this.hide();
    this.onClose?.();
  };

  private readonly onKeyDown = (e: KeyboardEvent) => {
    if (!this.visible) return;
    if (e.code !== 'Enter' && e.code !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat) return;
    if (e.code === 'Escape') {
      this.close();
      return;
    }
    if (performance.now() - this.openedAt < ENTER_ARM_MS) return;
    if (document.activeElement === this.secondary) this.close();
    else this.restart();
  };

  static {
    // Registered when the module loads, so it runs before the pause menu's own window-capture
    // Escape listener (which is registered in the Menu constructor, later than this file's import).
    window.addEventListener('keydown', (e) => {
      const screen = ResultsScreen.active;
      if (screen?.visible) screen.onKeyDown(e);
    }, true);
  }
}
