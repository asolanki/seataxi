/**
 * The end-of-shift results screen: a thermal receipt — "SHIFT STATEMENT" — printed by the taxi
 * meter and tallied like an arcade scoreboard. Earned lines slam in one after another and a
 * 7-segment running total climbs; cost lines land in red and drop it; then the take-home lands
 * and a rubber stamp passes judgement on your hourly rate. Self-contained: it creates its own
 * overlay, its own stylesheet, and owns nothing else on the page.
 */
import './fonts';
import type { ShiftCosts } from './fares';
import { tierAt, type Filed } from './career';
import { CAREER_TIERS, UNLOCKS } from './lore';
import { drawReceipt, RECEIPT_SIZES, shareText, type ReceiptFormat, type Statement } from './receipt';
import { canShareFile, copy, download, fileName, loadShareFonts, postToX, shareFile, toBlob } from './share';

export interface ShiftStats {
  slotId: 'mon' | 'sat' | 'fri' | 'sun';
  slotLabel: string;
  rides: number;
  /** Your share of fares. */
  fares: number;
  tips: number;
  /** Training data: what SeaTaxi paid for your clips. */
  trainingData: number;
  /** Clips sold as training data. */
  clips: number;
  /** Of those, route optimizations (creative shortcuts). */
  shortcuts: number;
  bestStreak: number;
  /** SeaTaxi's share of fares plus its fees. */
  kept: number;
  /** Incidents: people who had to jump clear of a taxi that would have hit them (each a licence strike). */
  incidents: number;
  /** Training data those incidents generated for SeaTaxi. */
  incidentData: number;
  /** Each licence strike's fine, in order. */
  strikes: number[];
  /** Retraining modules (dispatch pauses) the strikes cost. */
  retrainings: number;
  /** People who jumped clear when the driver wasn't at fault, and what SeaTaxi sold that footage for. */
  scares: number;
  scareData: number;
  crashes: number;
  costs: ShiftCosts;
  /** Shift length on the game clock, in hours. */
  hours: number;
  /** Seattle minimum wage, $/h. */
  minimumWage: number;
  rating: number | null;
  autonomy: { before: number; after: number; memos: string[] } | null;
  /** A daily shift: the statement prints the day's board and Retry replays the same day. */
  daily?: { day: string };
  /** The driver's board handle, if this device has one: it signs the shared picture. */
  handle?: string | null;
  /** Where the shift was driven ("Pier 66"), for the shared picture, which prints it with the real date. */
  place?: string;
  /** The career: this shift filed on the driver file (career.ts); absent, no career block. */
  career?: Filed;
}

/** One row of the daily board. */
export interface BoardRow { rank: number; handle: string; /** Dollars. */ score: number }

/** What the daily board on the statement shows. */
export type BoardView =
  | { state: 'sign'; error?: string }
  | { state: 'posting'; handle: string }
  | { state: 'offline'; message: string }
  | { state: 'ranked'; handle: string; rank: number; best: boolean; score: number; entries: BoardRow[] };

type SlotId = ShiftStats['slotId'];

interface BestRecord {
  /** Net take-home, the only number worth comparing between shifts. */
  takeHome: number;
  rides: number;
  trainingData: number;
}

/** Per-slot records plus the best shift across every slot. */
type Bests = { [K in SlotId]?: BestRecord } & { overall?: BestRecord };

type TierId = 'platinum' | 'gold' | 'silver' | 'bronze' | 'probation' | 'deactivated';

interface Tier {
  label: string;
  blurb: string;
}

type VerdictId = 'below' | 'above' | 'paid';

/** A money line of the tally: one row plus its small note, in the order it lands. */
interface Line {
  el: HTMLElement;
  num: HTMLElement;
  note: HTMLElement | null;
  value: number;
  cost: boolean;
  /** Big costs shake the running total when they land. */
  big: boolean;
  start: number;
  shown: boolean;
  /** Last value written to the DOM, in cents, so we only touch text when it changes. */
  cents: number;
}

const SLOT_IDS: SlotId[] = ['mon', 'sat', 'fri', 'sun'];
const BESTS_KEY = 'seataxi.bests';
/** Stored records carry this so a record from an older statement shape is ignored, not misread. */
const BESTS_VERSION = 2;
const REDUCED_QUERY = '(prefers-reduced-motion: reduce)';

/** Take-home thresholds for the contractor tiers, in dollars: net, after every cost. */
const PLATINUM_TAKE = 120;
const GOLD_TAKE = 85;
const SILVER_TAKE = 55;
const BRONZE_TAKE = 28;
/** Platinum needs this average rating; below the floor the account is deactivated. */
const PLATINUM_RATING = 4.6;
const DEACTIVATED_RATING = 2.5;

/**
 * Tally timing (ms). Lines land one after another, then the take-home, the rate and the stamp:
 * a shift with seven printed lines stamps at about 3.9 s, a full nine-line one at about 4.5 s.
 */
const LEAD_MS = 320;
/** Each line lands this long after the one before. */
const STAGGER_MS = 300;
/** A line counts up over this long inside its slot. */
const ROLL_MS = 250;
/** Beat after the last cost before the take-home lands. */
const BREATHE_MS = 420;
const TAKE_ROLL_MS = 560;
const RATE_GAP_MS = 90;
const RATE_ROLL_MS = 300;
const STAMP_GAP_MS = 80;
/** The rubber stamp's slam animation. */
const SLAM_MS = 420;
/** By the time the fine print prints, the stamp has landed. */
const PRINT_GAP_MS = 300;
/** The career bar fills with the take-home, over this long (promotions flash as it crosses). */
const CAREER_ROLL_MS = 1100;
/** Enter on a promotion memo waits this long, so the Enter that skipped the tally cannot dismiss it. */
const MEMO_ARM_MS = 450;

/** A cost at least this big (dollars) shakes the running total when it lands. */
const SHAKE_MIN = 15;
/** How long the running total stays red after a cost lands (ms). */
const HIT_MS = 260;
/** Costs under this print as nothing; the lease, insurance and charging always print. */
const COST_EPS = 0.005;
/** Enter restarts only after this long, so a key held from driving cannot restart by accident. */
const ENTER_ARM_MS = 600;

/** Buttons name their key (" · Enter") only where there is a keyboard to press it on. */
const KEY_HINTS = !matchMedia('(pointer: coarse)').matches;
const key = (name: string) => (KEY_HINTS ? ` · ${name}` : '');
const SKIP_LABEL = `Skip the tally${key('Enter')}`;
const RESTART_LABEL = `One more shift${key('Enter')}`;
const DAILY_RESTART_LABEL = `Retry today's shift${key('Enter')}`;

const TIERS: Record<TierId, Tier> = {
  platinum: { label: 'Platinum Partner', blurb: 'Congratulations. Your bonus is a badge.' },
  gold: { label: 'Gold Contractor', blurb: 'Gold comes with priority support: a form that answers with a form.' },
  silver: { label: 'Silver', blurb: 'Dependable, replaceable and on time. SeaTaxi has filed you under "coverage".' },
  bronze: { label: 'Bronze', blurb: 'You qualified for a certificate. It is a PDF. It says "participant".' },
  probation: { label: 'Probation', blurb: 'Your metrics were flagged as human-shaped. A training module has been assigned to you.' },
  deactivated: { label: 'Deactivated', blurb: 'Your account is under review. The review is automated.' },
};

const EMPTY_BEST: BestRecord = { takeHome: 0, rides: 0, trainingData: 0 };

/** Take-home decides the tier, but a rating below the floor ends your contract regardless. */
function tierFor(takeHome: number, rating: number | null): TierId {
  if (takeHome <= 0 || (rating !== null && rating < DEACTIVATED_RATING)) return 'deactivated';
  if (takeHome >= PLATINUM_TAKE && rating !== null && rating >= PLATINUM_RATING) return 'platinum';
  if (takeHome >= GOLD_TAKE) return 'gold';
  if (takeHome >= SILVER_TAKE) return 'silver';
  if (takeHome >= BRONZE_TAKE) return 'bronze';
  return 'probation';
}

/**
 * The stamp on the hourly rate. Below minimum wage is the normal outcome, so the above-minimum
 * case gets the grudging one.
 */
function verdictFor(takeHome: number, hourly: number, minimumWage: number): VerdictId {
  if (takeHome < -COST_EPS) return 'paid';
  if (minimumWage > 0 && hourly < minimumWage - 0.005) return 'below';
  return 'above';
}

const positive = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

const asRecord = (v: unknown): BestRecord => {
  const r = (v ?? {}) as Partial<BestRecord>;
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
  return { takeHome: num(r.takeHome), rides: num(r.rides), trainingData: num(r.trainingData) };
};

function loadBests(): Bests {
  try {
    const raw = localStorage.getItem(BESTS_KEY);
    if (!raw) return {};
    const data = JSON.parse(raw) as Record<string, unknown>;
    if (!data || typeof data !== 'object') return {};
    // An older shape stored gross earnings, which would make every honest shift look like a loss.
    if (data.v !== BESTS_VERSION) return {};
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
    localStorage.setItem(BESTS_KEY, JSON.stringify({ v: BESTS_VERSION, ...bests }));
  } catch {
    // Storage can be unavailable (private mode): a missing record is not worth breaking the shift over.
  }
}

/** Dollars for the printed page; a leading minus for money going the wrong way. */
const money = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Speckle multiply overlay that roughens the stamp like uneven ink on cheap thermal paper. */
const INK_NOISE = "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='3' stitchTiles='stitch'/%3E%3CfeColorMatrix type='saturate' values='0'/%3E%3C/filter%3E%3Crect width='140' height='140' filter='url(%23n)'/%3E%3C/svg%3E\")";

const STYLE = `
  #st-results {
    position: fixed; inset: 0; z-index: 900; display: grid; place-items: center;
    box-sizing: border-box; padding: 16px; pointer-events: auto;
    background: radial-gradient(120% 82% at 50% 44%, rgba(4, 6, 8, 0.44) 0%, rgba(3, 4, 6, 0.82) 100%);
    font-family: 'IBM Plex Mono', ui-monospace, monospace; color: #222;
    animation: st-results-in 170ms ease both;
    /* The statement reads bigger than the HUD: an extra zoom on top of --ui where there's room. */
    --st-zoom: calc(var(--ui, 1) * 1.3);
  }
  @media (max-height: 900px) { #st-results { --st-zoom: calc(var(--ui, 1) * 1.15); } }
  @media (max-height: 640px) { #st-results { --st-zoom: var(--ui, 1); } }
  #st-results[hidden] { display: none; }
  #st-results [hidden] { display: none !important; }
  #st-results .st-card {
    display: flex; flex-direction: column; box-sizing: border-box;
    zoom: var(--st-zoom);
    width: min(clamp(360px, 34vw, 560px), calc((100vw - 32px) / var(--st-zoom)));
    max-height: min(820px, calc((100dvh - 32px) / var(--st-zoom)));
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
  /* Share: an amber key on the meter housing, lit once the statement has printed. */
  #st-results .st-share {
    margin-left: 10px; padding: 4px 8px 3px; border: 1.5px solid #ffb000; border-radius: 4px; box-shadow: 0 0 8px rgba(255, 138, 0, 0.35);
    background: transparent; color: #ffb000; font: 900 11px/1 'Doto', monospace; letter-spacing: 0.08em; text-transform: uppercase;
    text-shadow: inherit; cursor: pointer;
  }
  #st-results .st-share:hover, #st-results .st-share:focus-visible { background: #ffb000; color: #111; text-shadow: none; }
  #st-results .st-share:focus-visible { outline: 3px solid #ffe400; outline-offset: 2px; }
  #st-results .st-share-sheet {
    position: absolute; inset: 0; z-index: 6; display: flex; align-items: center; justify-content: center;
    padding: 12px; box-sizing: border-box; background: #0b0b0d;
  }
  #st-results .st-share-paper { width: 100%; max-height: 100%; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; color: #efece3; }
  #st-results .st-share-title {
    margin: 0; font: 900 15px/1 'Doto', monospace; letter-spacing: 0.1em; text-transform: uppercase;
    color: #ffb000; text-shadow: 0 0 8px rgba(255, 138, 0, 0.55);
  }
  #st-results .st-share-shapes { display: flex; }
  #st-results .st-share-shapes button {
    flex: 1 1 0; padding: 7px 8px 6px; border: 3px solid #0b0b0d; background: #232327; color: #efece3; cursor: pointer;
    font: italic 900 12px/1.1 'Rubik', sans-serif; text-transform: uppercase;
  }
  #st-results .st-share-shapes button:first-child { border-radius: 7px 0 0 7px; }
  #st-results .st-share-shapes button:last-child { border-radius: 0 7px 7px 0; border-left-width: 0; }
  #st-results .st-share-shapes button[aria-pressed="true"] { background: #ffb000; color: #14130f; }
  #st-results .st-share-shapes small { display: block; font: 500 8.5px/1.3 'IBM Plex Mono', monospace; font-style: normal; opacity: 0.75; }
  #st-results .st-share-img {
    display: block; width: 100%; min-height: 80px; max-height: calc(44dvh / var(--st-zoom)); object-fit: contain;
    border-radius: 4px; background: #000; box-shadow: 0 0 0 2px #000, 0 8px 20px rgba(0, 0, 0, 0.6);
  }
  #st-results .st-share-say { margin: 0; font: 500 10px/1.45 'IBM Plex Mono', monospace; color: #c9c5ba; }
  #st-results .st-share-actions { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
  #st-results .st-share-actions button, #st-results .st-share-done {
    min-height: 40px; padding: 6px 8px; border: 3px solid #0b0b0d; border-radius: 8px; cursor: pointer;
    font: italic 900 12.5px/1.05 'Rubik', sans-serif; text-transform: uppercase;
    color: #efece3; background: #232327; box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14), 0 4px 0 #0b0b0d;
  }
  #st-results .st-share-actions .st-share-go { grid-column: 1 / -1; color: #14130f; background: #ffe400; font-size: 15px; }
  #st-results .st-share-actions button:active, #st-results .st-share-done:active { transform: translateY(3px); box-shadow: 0 1px 0 #0b0b0d; }
  #st-results .st-share-actions button:focus-visible, #st-results .st-share-done:focus-visible, #st-results .st-share-shapes button:focus-visible { outline: 3px solid #ffb000; outline-offset: 2px; }
  #st-results .st-share-done { background: transparent; box-shadow: none; border-color: #38383d; font-size: 11px; }

  /* Stage: dark printer throat. Clips the paper while it feeds in. */
  #st-results .st-stage {
    position: relative; display: flex; flex: 1 1 auto; min-height: 0;
    padding: 10px 0; box-sizing: border-box; overflow: clip;
    background: linear-gradient(180deg, #060607 0%, #0c0c0e 100%);
  }

  /* The receipt itself. */
  #st-results .st-paper {
    --tear: 9px;
    position: relative; display: flex; flex-direction: column;
    flex: 1 1 auto; min-width: 0; min-height: 0;
    color: #222; background-color: #fbfaf5;
    background-image:
      radial-gradient(140% 55% at 50% 0%, rgba(255, 255, 255, 0.7) 0%, rgba(255, 255, 255, 0) 60%),
      repeating-linear-gradient(0deg, rgba(34, 34, 34, 0.02) 0 1px, transparent 1px 5px);
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.5);
    animation: st-feed 700ms steps(7, end) both;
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

  /* The statement itself. Scrolls when the shift prints more than the screen shows. */
  #st-results .st-body {
    flex: 1 1 auto; min-height: 0; padding: 11px 14px 10px;
    overflow-y: auto; overflow-x: hidden;
    scrollbar-width: thin; scrollbar-color: #c6c0af transparent;
  }
  #st-results .st-body::-webkit-scrollbar { width: 6px; }
  #st-results .st-body::-webkit-scrollbar-track { background: transparent; }
  #st-results .st-body::-webkit-scrollbar-thumb { background: #cfc9b9; border-radius: 3px; }

  #st-results .st-head { padding-bottom: 6px; border-bottom: 2px dashed rgba(34, 34, 34, 0.3); }
  #st-results .st-head-top { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
  #st-results .st-title {
    margin: 0; font-size: 15px; font-weight: 700; line-height: 1.1;
    letter-spacing: 0.02em; text-transform: uppercase;
  }
  #st-results .st-head-no { flex: 0 0 auto; font-size: 9px; font-weight: 500; letter-spacing: 0.08em; color: #7d776a; }
  #st-results .st-slot { margin: 3px 0 0; font-size: 11.5px; font-weight: 500; line-height: 1.3; color: #3b362c; }
  #st-results .st-head-meta {
    display: flex; align-items: center; gap: 4px;
    margin: 4px 0 0; font-size: 9px; font-weight: 500; letter-spacing: 0.08em;
    text-transform: uppercase; color: #7d776a; font-variant-numeric: tabular-nums;
  }
  #st-results .st-head-meta .st-tag { margin-left: auto; transform-origin: 100% 50%; }

  /* Running take-home: a 7-segment meter face printed into the paper. */
  #st-results .st-led {
    position: relative; display: flex; align-items: center; gap: 8px;
    margin-top: 8px; padding: 7px 9px 6px; border-radius: 4px; overflow: hidden;
    background: linear-gradient(180deg, #1b1b20 0%, #0b0b0d 58%, #050506 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14), inset 0 -3px 7px rgba(0, 0, 0, 0.85),
      0 2px 0 rgba(34, 34, 34, 0.16);
  }
  #st-results .st-led::before {
    content: ""; position: absolute; inset: 0 0 auto; height: 3px;
    background: repeating-linear-gradient(45deg, #ffe400 0 5px, #141416 5px 10px);
    opacity: 0.8;
  }
  #st-results .st-led-label {
    font-family: 'Doto', monospace; font-weight: 900; font-size: 9px; line-height: 1;
    letter-spacing: 0.12em; text-transform: uppercase; color: #ffb000;
    text-shadow: 0 0 7px rgba(255, 138, 0, 0.5); white-space: nowrap;
  }
  #st-results .st-led-row {
    display: flex; align-items: baseline; gap: 1px; margin-left: auto;
    font-family: 'DSEG7', monospace; font-size: 25px; line-height: 1.22;
    color: #43ff7a; text-shadow: 0 0 10px rgba(67, 255, 122, 0.5);
  }
  #st-results .st-led-cur {
    font-family: 'Overpass', sans-serif; font-weight: 800; font-size: 13px;
    color: #ffb000; text-shadow: 0 0 6px rgba(255, 138, 0, 0.5); margin-right: 2px;
  }
  #st-results .st-led-num { font-weight: 400; letter-spacing: 0; font-variant-numeric: tabular-nums; }
  #st-results .st-led.st-neg .st-led-num, #st-results .st-led.st-neg .st-led-sign { color: #ff2d2d; text-shadow: 0 0 11px rgba(255, 45, 45, 0.6); }
  #st-results .st-led.st-dip .st-led-num { color: #ff2d2d; text-shadow: 0 0 11px rgba(255, 45, 45, 0.55); }
  #st-results .st-led.st-shake { animation: st-shake 260ms steps(1, end) both; }

  /* Ledger sections. */
  #st-results .st-sec { margin-top: 8px; }
  #st-results .st-sec-head {
    display: flex; align-items: center; gap: 6px; margin: 0;
    font-family: 'Doto', monospace; font-weight: 900; font-size: 11px; line-height: 1;
    letter-spacing: 0.12em; text-transform: uppercase; color: #222;
  }
  #st-results .st-sec-head::before {
    content: ""; width: 5px; height: 5px; background: #0f6b4a; flex: 0 0 auto;
  }
  #st-results .st-sec-head::after {
    content: ""; flex: 1 1 auto; height: 2px; background: rgba(34, 34, 34, 0.16);
  }
  #st-results .st-sec[data-sec="costs"] .st-sec-head,
  #st-results .st-sec[data-sec="costs"] .st-sec-head::before { color: #b02318; }
  #st-results .st-sec[data-sec="costs"] .st-sec-head::before { background: #b02318; }

  #st-results .st-line { opacity: 0.2; }
  #st-results .st-line.st-on { animation: st-land 300ms cubic-bezier(0.18, 1.28, 0.34, 1) both; }
  #st-results .st-row { display: flex; align-items: flex-end; min-height: 19px; font-size: 11.5px; line-height: 1.35; }
  #st-results .st-key { flex: 0 0 auto; font-weight: 500; color: #2b2721; white-space: nowrap; }
  #st-results .st-key small {
    margin-left: 4px; color: #7d776a; font-size: 8.5px; font-weight: 500;
    letter-spacing: 0.03em; text-transform: uppercase; white-space: nowrap;
  }
  #st-results .st-lead {
    flex: 1 1 auto; min-width: 10px; margin: 0 7px 4px;
    border-bottom: 2px dotted rgba(34, 34, 34, 0.3);
  }
  #st-results .st-val {
    flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: flex-end;
    font-weight: 700; font-variant-numeric: tabular-nums;
  }
  #st-results .st-num { font-style: normal; font-variant-numeric: tabular-nums; }
  #st-results .st-line[data-cost="1"] .st-num { color: #b02318; }
  #st-results .st-note {
    margin: 0; font-size: 8.5px; font-weight: 500; line-height: 1.35;
    letter-spacing: 0.03em; text-transform: uppercase; color: #8a8172;
    text-align: right; font-variant-numeric: tabular-nums;
    opacity: 0; transition: opacity 240ms ease 70ms;
  }
  #st-results .st-note.st-on { opacity: 1; }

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
  /* A row wearing a sticker needs room so it doesn't sit on the note underneath. */
  #st-results .st-row:has(.st-tag.on) { margin-bottom: 7px; }

  /* Take-home: the big number. */
  #st-results .st-total { margin-top: 9px; padding-top: 6px; border-top: 3px double #222; }
  #st-results .st-total-key {
    display: flex; align-items: baseline; gap: 7px;
    font-family: 'Rubik', sans-serif; font-style: italic; font-weight: 900;
    font-size: 15px; line-height: 1; letter-spacing: 0.005em; text-transform: uppercase; color: #14130f;
  }
  #st-results .st-total-key small {
    margin-left: auto; font-family: 'IBM Plex Mono', monospace; font-style: normal; font-weight: 500;
    font-size: 8.5px; letter-spacing: 0.07em; color: #7d776a; text-transform: uppercase;
  }
  #st-results .st-total-panel {
    display: flex; align-items: baseline; justify-content: flex-end; gap: 2px;
    margin-top: 4px; padding: 3px 11px 5px; border-radius: 4px;
    background: linear-gradient(180deg, #17171b 0%, #08080a 62%, #040405 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.13), inset 0 -4px 9px rgba(0, 0, 0, 0.85),
      0 2px 0 rgba(34, 34, 34, 0.18);
    font-family: 'DSEG7', monospace; font-size: 36px; line-height: 1.2;
    color: rgba(67, 255, 122, 0.18); text-shadow: none;
    overflow: hidden;
  }
  #st-results .st-total-panel.st-on {
    color: #43ff7a; text-shadow: 0 0 14px rgba(67, 255, 122, 0.45);
    animation: st-pop 280ms cubic-bezier(0.2, 1.4, 0.35, 1) both;
  }
  #st-results .st-total-cur {
    font-family: 'Overpass', sans-serif; font-weight: 800; font-size: 19px;
    color: #ffb000; text-shadow: 0 0 8px rgba(255, 138, 0, 0.5); margin-right: 3px;
  }
  #st-results .st-total-num { font-weight: 400; font-variant-numeric: tabular-nums; }
  #st-results .st-total-panel.st-neg { color: #ff2d2d; text-shadow: 0 0 16px rgba(255, 45, 45, 0.55); }

  #st-results .st-rate {
    margin: 6px 0 0; font-size: 10.5px; font-weight: 700; line-height: 1.4;
    color: #2b2721; font-variant-numeric: tabular-nums;
    opacity: 0.25;
  }
  #st-results .st-rate.st-on { animation: st-print 240ms ease both; }
  #st-results .st-rate-cur, #st-results .st-rate b { font-weight: 700; }
  #st-results .st-rate.st-under .st-rate-num { color: #b02318; }
  #st-results .st-rate-min { color: #5c564a; font-weight: 500; }
  #st-results .st-best {
    margin: 5px 0 0; font-size: 9px; font-weight: 700; letter-spacing: 0.06em;
    text-transform: uppercase; color: #7d776a; text-align: right;
    font-variant-numeric: tabular-nums; opacity: 0.2;
    transition: opacity 200ms ease;
  }
  #st-results .st-best.on { opacity: 1; }

  /* The verdict: a rubber stamp slammed on the paper. */
  #st-results .st-stamp-slot { padding: 9px 0 1px; overflow: hidden; }
  #st-results .st-stamp {
    --stamp: #c40000;
    position: relative; display: flex; flex-direction: column; align-items: center; gap: 3px;
    width: 100%; box-sizing: border-box; margin: 0 auto;
    padding: 5px 12px 6px;
    border: 4px solid var(--stamp); border-radius: 7px;
    box-shadow: inset 0 0 0 2px #fbfaf5, inset 0 0 0 3.5px var(--stamp);
    color: var(--stamp); text-align: center; text-transform: uppercase;
    font-family: 'Rubik', sans-serif; font-style: italic; font-weight: 900;
    opacity: 0; transform: rotate(-10deg) scale(1.85); transform-origin: 50% 55%;
    mix-blend-mode: multiply;
  }
  #st-results .st-stamp[data-verdict="above"] { --stamp: #0f6b4a; }
  #st-results .st-stamp::after {
    content: ""; position: absolute; inset: -3px; pointer-events: none;
    background-image: ${INK_NOISE}; background-size: 120px 120px;
    opacity: 0.22; mix-blend-mode: multiply; border-radius: 5px;
  }
  #st-results .st-stamp.st-shown { opacity: 1; transform: rotate(-4deg); }
  #st-results .st-stamp.st-slam { animation: st-slam ${SLAM_MS}ms cubic-bezier(0.2, 0.85, 0.25, 1.15) both; }
  #st-results .st-stamp-main {
    max-width: 100%; font-size: 23px; font-style: italic; font-weight: 900; line-height: 1.05;
    letter-spacing: -0.015em; color: var(--stamp); -webkit-text-stroke: 1.6px currentColor;
  }
  #st-results .st-stamp-sub {
    max-width: 100%; color: var(--stamp); opacity: 0.85;
    font-family: 'IBM Plex Mono', monospace; font-style: normal; font-weight: 500;
    font-size: 9px; line-height: 1.3; text-transform: uppercase;
  }

  /* Corporate fine print, printed after the stamp lands. */
  #st-results .st-fine-print { opacity: 0.16; }
  #st-results .st-fine-print.st-on { animation: st-print 280ms ease both; }
  #st-results .st-settle {
    margin-top: 9px; padding-top: 6px; border-top: 2px dashed rgba(34, 34, 34, 0.3);
  }
  #st-results .st-kept, #st-results .st-incidents {
    margin: 0; font-size: 10px; line-height: 1.5; color: #3b362c;
    font-variant-numeric: tabular-nums;
  }
  #st-results .st-kept b { font-weight: 700; }
  #st-results .st-incidents { color: #8a3b12; }
  #st-results .st-rating {
    display: flex; align-items: center; gap: 7px; margin-top: 5px;
    font-size: 10px; color: #3b362c; font-variant-numeric: tabular-nums;
  }
  #st-results .st-rating::before {
    content: "Rating"; font-size: 8.5px; font-weight: 700; letter-spacing: 0.04em;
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

  #st-results .st-auto { margin-top: 7px; padding-top: 6px; border-top: 2px dashed rgba(34, 34, 34, 0.3); }
  #st-results .st-auto-line {
    margin: 0; font-size: 9px; font-weight: 700; letter-spacing: 0.03em;
    text-transform: uppercase; color: #222; font-variant-numeric: tabular-nums;
  }
  #st-results .st-auto-num { color: #b8530f; }
  #st-results .st-auto-delta {
    display: block; margin-top: 2px; font-size: 8.5px; font-weight: 500;
    letter-spacing: 0.02em; text-transform: none; color: #7d776a;
  }
  #st-results .st-memos {
    display: flex; flex-direction: column; gap: 4px; margin: 6px 0 0; padding: 0; list-style: none;
  }
  #st-results .st-memos li {
    padding: 4px 7px 4px 8px; border-left: 3px solid #c9c3b2;
    background: rgba(34, 34, 34, 0.04);
    font-size: 9.5px; line-height: 1.4; color: #4a453a;
  }

  /* Contractor tier: the small second stamp. */
  #st-results .st-tier-slot { display: flex; justify-content: flex-end; margin-top: 8px; }
  #st-results .st-tier {
    --stamp: #b07a00;
    position: relative; max-width: 86%; box-sizing: border-box;
    padding: 4px 9px 5px; border: 2.5px solid var(--stamp); border-radius: 4px;
    transform: rotate(2.2deg); transform-origin: 100% 50%;
    color: var(--stamp); text-align: right; text-transform: uppercase;
    mix-blend-mode: multiply;
  }
  #st-results .st-tier[data-tier="platinum"] { --stamp: #0f6b4a; }
  #st-results .st-tier[data-tier="gold"] { --stamp: #a97600; }
  #st-results .st-tier[data-tier="silver"] { --stamp: #5b6b78; }
  #st-results .st-tier[data-tier="bronze"] { --stamp: #9a5327; }
  #st-results .st-tier[data-tier="probation"] { --stamp: #b8530f; }
  #st-results .st-tier[data-tier="deactivated"] { --stamp: #c40000; }
  #st-results .st-tier-name {
    display: block; font-family: 'Rubik', sans-serif; font-style: italic; font-weight: 900;
    font-size: 12.5px; line-height: 1.1; letter-spacing: 0.005em; color: var(--stamp);
  }
  #st-results .st-tier-blurb {
    display: block; margin-top: 2px; color: var(--stamp); opacity: 0.82;
    font-family: 'IBM Plex Mono', monospace; font-weight: 500; font-size: 7.5px;
    line-height: 1.35; text-transform: none;
  }

  #st-results .st-barcode {
    height: 18px; margin: 9px 0 0; opacity: 0.82;
    background-image: repeating-linear-gradient(90deg,
      #222 0 2px, transparent 2px 4px, #222 4px 6px, transparent 6px 9px,
      #222 9px 11px, transparent 11px 14px, #222 14px 15px, transparent 15px 19px);
  }
  #st-results .st-fine {
    margin: 4px 0 0; font-size: 8px; font-weight: 500; letter-spacing: 0.07em;
    text-transform: uppercase; color: #7d776a; text-align: center;
  }
  #st-results .st-sr {
    position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0;
    overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0;
  }

  /* Arcade controls in the meter housing, not on the paper. */
  #st-results .st-actions {
    flex: 0 0 auto; display: flex; gap: 10px;
    padding: 10px 12px 14px;
    background: linear-gradient(180deg, #1d1d21 0%, #101013 55%, #08080a 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1);
  }
  #st-results .st-actions button {
    box-sizing: border-box; min-height: 48px; padding: 7px 10px;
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
  #st-results .st-daily {
    flex: 1 1 0; font-size: 13px; color: #0b2a22; background: #3fd0b0;
    border: 4px solid #0b0b0d; box-shadow: 0 5px 0 #0b0b0d;
  }
  #st-results .st-daily:hover { filter: brightness(1.06); }
  #st-results .st-daily:active { transform: translateY(4px); box-shadow: 0 1px 0 #0b0b0d; }
  #st-results .st-actions button:focus-visible { outline: 3px solid #ffb000; outline-offset: 3px; }

  /* The daily board: today's top ten printed under the stamp, and where you landed. */
  #st-results .st-board { margin-top: 10px; padding-top: 6px; border-top: 2px dashed rgba(34, 34, 34, 0.3); }
  #st-results .st-board .st-sec-head::before { background: #b07a00; }
  #st-results .st-board-day { margin-left: 2px; font: 500 8.5px/1 'IBM Plex Mono', monospace; letter-spacing: 0.03em; color: #7d776a; }
  #st-results .st-sign { margin: 7px 0 0; }
  #st-results .st-sign-label { display: block; font-size: 9px; font-weight: 700; letter-spacing: 0.03em; text-transform: uppercase; color: #222; }
  #st-results .st-sign-row { display: flex; gap: 6px; margin-top: 4px; }
  #st-results .st-handle {
    flex: 1 1 auto; min-width: 0; padding: 5px 7px 4px; box-sizing: border-box;
    font: 700 13px/1.2 'IBM Plex Mono', monospace; color: #14130f; background: #fffdf4;
    border: 2px solid #222; border-radius: 4px;
  }
  #st-results .st-handle:focus { outline: 2px solid #ffb000; outline-offset: 1px; }
  #st-results .st-sign-go {
    flex: 0 0 auto; padding: 4px 12px 3px; cursor: pointer;
    font: italic 900 12px/1 'Rubik', sans-serif; text-transform: uppercase; color: #14130f;
    background: #ffe400; border: 2px solid #0b0b0d; border-radius: 4px; box-shadow: 0 2px 0 #0b0b0d;
  }
  #st-results .st-board-status { margin: 5px 0 0; font-size: 9.5px; line-height: 1.4; color: #3b362c; }
  #st-results .st-board-status.st-err { color: #b02318; }
  #st-results .st-board-list { margin: 5px 0 0; padding: 0; list-style: none; }
  #st-results .st-board-list .st-row { min-height: 16px; font-size: 10.5px; }
  #st-results .st-board-list .st-key b { display: inline-block; min-width: 3ch; font-weight: 700; color: #7d776a; }
  #st-results .st-board-list .st-me { margin: 0 -4px; padding: 0 4px; background: rgba(255, 228, 0, 0.45); }
  #st-results .st-board-list .st-me .st-key { font-weight: 700; }
  #st-results .st-board-list .st-gap { text-align: center; color: #8a8172; font-size: 9px; line-height: 1.2; }

  @keyframes st-results-in { from { opacity: 0; } to { opacity: 1; } }
  @keyframes st-card-in { from { opacity: 0; transform: translateY(10px) scale(0.99); } to { opacity: 1; transform: none; } }
  @keyframes st-feed { from { transform: translateY(calc(100% + 2px)); } to { transform: translateY(0); } }
  @keyframes st-led { 0% { opacity: 1; } 50% { opacity: 0.2; } 100% { opacity: 1; } }
  @keyframes st-land {
    0% { opacity: 0; transform: translateX(-9px) scale(1.14); }
    62% { opacity: 1; transform: translateX(1px) scale(0.985); }
    100% { opacity: 1; transform: none; }
  }
  @keyframes st-pop {
    0% { transform: scale(1.12); }
    60% { transform: scale(0.988); }
    100% { transform: none; }
  }
  @keyframes st-print { from { opacity: 0; transform: translateY(5px); } to { opacity: 1; transform: none; } }
  @keyframes st-sticker {
    0% { opacity: 0; transform: rotate(-17deg) scale(1.75); }
    55% { opacity: 1; transform: rotate(-4deg) scale(0.92); }
    100% { opacity: 1; transform: rotate(-7deg) scale(1); }
  }
  @keyframes st-shake {
    0% { transform: translateX(0); }
    16% { transform: translateX(-3px); }
    34% { transform: translateX(3px); }
    52% { transform: translateX(-2px); }
    72% { transform: translateX(2px); }
    88% { transform: translateX(-1px); }
    100% { transform: translateX(0); }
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
    #st-results { padding: 9px; }
    #st-results .st-stage { padding: 8px 0; }
    #st-results .st-body { padding: 11px 13px 9px; }
    #st-results .st-title { font-size: 13.5px; }
    #st-results .st-slot { font-size: 10.5px; }
    #st-results .st-led { margin-top: 7px; padding: 7px 8px 5px; }
    #st-results .st-led-row { font-size: 21px; }
    #st-results .st-row { font-size: 11.5px; min-height: 18px; }
    #st-results .st-total-key { font-size: 14px; }
    #st-results .st-total-panel { font-size: 33px; padding: 5px 9px 6px; }
    #st-results .st-stamp-slot { padding: 9px 0 2px; }
    #st-results .st-stamp { padding: 5px 11px 6px; }
    #st-results .st-stamp-main { font-size: 16px; }
    #st-results .st-tier-name { font-size: 11.5px; }
    #st-results .st-actions { padding: 8px 10px 11px; gap: 8px; }
    #st-results .st-actions button { min-height: 44px; }
    #st-results .st-primary { font-size: 13.5px; }
    #st-results .st-secondary { font-size: 11.5px; }
    #st-results .st-daily { font-size: 11.5px; }
    #st-results .st-barcode { height: 20px; margin-top: 9px; }
  }
  @media (max-width: 380px) {
    #st-results .st-actions { flex-direction: column; }
  }
  @media (prefers-reduced-motion: reduce) {
    #st-results, #st-results .st-card, #st-results .st-paper,
    #st-results .st-meter-led, #st-results .st-stamp, #st-results .st-line,
    #st-results .st-total-panel, #st-results .st-rate, #st-results .st-fine-print,
    #st-results .st-led { animation: none; }
    #st-results .st-line, #st-results .st-fine-print, #st-results .st-rate { opacity: 1; }
    #st-results .st-total-panel { opacity: 1; }
    #st-results .st-note { transition: none; }
    #st-results .st-stamp, #st-results .st-stamp.st-slam { opacity: 1; transform: rotate(-4deg); }
    #st-results .st-tag { transition: none; }
    #st-results .st-tag.on { animation: none; transform: rotate(-7deg); }
  }

  /* Career: the ladder bar under the take-home, and the promotion memo stapled over the statement. */
  #st-results .st-card { position: relative; }
  #st-results .st-career { margin-top: 10px; padding-top: 7px; border-top: 2px dashed rgba(34, 34, 34, 0.3); opacity: 0.16; }
  #st-results .st-career.st-on { opacity: 1; animation: st-print 240ms ease both; }
  #st-results .st-career-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; font-variant-numeric: tabular-nums; }
  #st-results .st-career-tier {
    font-family: 'Rubik', sans-serif; font-style: italic; font-weight: 900; font-size: 13px;
    line-height: 1.1; text-transform: uppercase; color: #0f6b4a;
  }
  #st-results .st-career-tier::before {
    content: "Career · "; font-family: 'IBM Plex Mono', monospace; font-style: normal;
    font-weight: 700; font-size: 8.5px; letter-spacing: 0.04em; color: #222;
  }
  #st-results .st-career-next { font-size: 9px; font-weight: 500; color: #7d776a; text-align: right; }
  #st-results .st-career-bar {
    position: relative; height: 10px; margin-top: 4px; overflow: hidden;
    border: 1.5px solid #222; border-radius: 2px;
    background: repeating-linear-gradient(90deg, transparent 0 9px, rgba(34, 34, 34, 0.12) 9px 10px);
  }
  #st-results .st-career-fill {
    position: absolute; inset: 0 auto 0 0; width: 0;
    background: repeating-linear-gradient(45deg, #1f9e6b 0 5px, #157a52 5px 10px);
  }
  #st-results .st-career.st-up .st-career-bar { animation: st-career-up 600ms ease-out both; }
  @keyframes st-career-up {
    0% { box-shadow: 0 0 0 0 rgba(31, 158, 107, 0.9); background-color: rgba(31, 158, 107, 0.5); }
    100% { box-shadow: 0 0 0 9px rgba(31, 158, 107, 0); background-color: transparent; }
  }
  #st-results .st-career-note { margin: 4px 0 0; font-size: 8.5px; line-height: 1.4; color: #7d776a; }
  #st-results .st-memo {
    position: absolute; inset: 0; z-index: 5; display: grid; place-items: center;
    padding: 16px; box-sizing: border-box; background: rgba(4, 6, 8, 0.66);
  }
  #st-results .st-memo-paper {
    position: relative; width: 100%; max-height: 100%; overflow-y: auto; box-sizing: border-box;
    padding: 13px 15px 13px; background: #fbfaf5; color: #222;
    border-top: 7px solid #1fb5a8; border-radius: 2px;
    box-shadow: 0 18px 44px rgba(0, 0, 0, 0.65);
    transform: rotate(-1.2deg);
    animation: st-memo-in 420ms cubic-bezier(0.2, 0.9, 0.3, 1.15) both;
  }
  @keyframes st-memo-in {
    from { opacity: 0; transform: translateY(46px) rotate(-7deg); }
    to { opacity: 1; transform: rotate(-1.2deg); }
  }
  #st-results .st-memo-from {
    margin: 0; padding-right: 92px; font-size: 8.5px; font-weight: 700; letter-spacing: 0.08em;
    text-transform: uppercase; color: #7d776a;
  }
  #st-results .st-memo-re { margin: 2px 0 0; font-size: 9.5px; color: #3b362c; }
  #st-results .st-memo-title {
    margin: 7px 0 0; font-family: 'Rubik', sans-serif; font-style: italic; font-weight: 900;
    font-size: 22px; line-height: 1.05; text-transform: uppercase; color: #0f6b4a;
  }
  #st-results .st-memo-body { margin: 7px 0 0; font-size: 10.5px; line-height: 1.5; color: #3b362c; }
  #st-results .st-memo-unlocks {
    display: flex; flex-direction: column; gap: 5px; margin: 9px 0 0; padding: 7px 0 0;
    list-style: none; border-top: 2px dashed rgba(34, 34, 34, 0.3);
  }
  #st-results .st-memo-unlocks li { font-size: 9.5px; line-height: 1.4; color: #4a453a; }
  #st-results .st-memo-unlocks b { display: block; font-size: 10.5px; color: #222; text-transform: uppercase; letter-spacing: 0.02em; }
  #st-results .st-memo-unlocks b::before { content: "Unlocked · "; color: #0f6b4a; }
  #st-results .st-memo-unlocks i { font-style: normal; color: #b8530f; }
  #st-results .st-memo-auto {
    margin: 9px 0 0; font-size: 9px; font-weight: 700; letter-spacing: 0.03em;
    text-transform: uppercase; color: #222; font-variant-numeric: tabular-nums;
  }
  #st-results .st-memo-auto b { color: #b8530f; }
  #st-results .st-memo-paper .st-memos:empty { display: none; }
  #st-results .st-memo-stamp {
    position: absolute; top: 13px; right: 12px; padding: 3px 8px 4px;
    border: 2.5px solid #0f6b4a; border-radius: 4px; transform: rotate(7deg);
    font-family: 'Rubik', sans-serif; font-style: italic; font-weight: 900; font-size: 13px;
    text-transform: uppercase; color: #0f6b4a; mix-blend-mode: multiply;
  }
  #st-results .st-memo[data-final] .st-memo-stamp { border-color: #c40000; color: #c40000; }
  #st-results .st-memo-actions { display: flex; gap: 8px; margin-top: 12px; }
  #st-results .st-memo-actions button {
    flex: 1 1 0; box-sizing: border-box; min-height: 42px; padding: 6px 9px; cursor: pointer;
    border: 3px solid #0b0b0d; border-radius: 7px; box-shadow: 0 4px 0 #0b0b0d;
    font-family: 'Rubik', sans-serif; font-style: italic; font-weight: 900; font-size: 13px;
    line-height: 1.05; text-transform: uppercase; color: #14130f; background: #ffe400;
  }
  #st-results .st-memo-watch:not([hidden]) + .st-memo-ok { color: #efece3; background: #232327; }
  #st-results .st-memo-actions button:active { transform: translateY(3px); box-shadow: 0 1px 0 #0b0b0d; }
  #st-results .st-memo-actions button:focus-visible { outline: 3px solid #ffb000; outline-offset: 3px; }
  @media (prefers-reduced-motion: reduce) {
    #st-results .st-career, #st-results .st-career.st-up .st-career-bar, #st-results .st-memo-paper { animation: none; }
    #st-results .st-career { opacity: 1; }
  }
`;

export class ResultsScreen {
  /** The screen that owns the keyboard. There is one in play; showing another takes the keys. */
  private static active: ResultsScreen | null = null;

  /** 'One more shift': start the next slot. */
  onRestart?: () => void;
  /** 'Free drive': dismiss without a new shift. */
  onClose?: () => void;
  /** 'Play today's shift' (shown after a shift that wasn't the daily). */
  onDaily?: () => void;
  /** The driver signed the daily statement with a handle (raw text; the caller validates). */
  onSign?: (handle: string) => void;
  /**
   * Called as each line of the tally lands, for sound: 'income' and 'cost' as each line slams
   * in, 'total' when the take-home lands, 'stamp' when the verdict is stamped. Skipping fires
   * only 'stamp'; a reduced-motion visit fires nothing, since everything is already final.
   */
  onTick?: (kind: 'income' | 'cost' | 'total' | 'stamp' | 'promotion') => void;
  /** 'Watch it drive' on the final promotion memo: hand the car to the autopilot for a lap. */
  onWatch?: () => void;
  /** 'Recut': play the shift's highlight reel (reel.ts), with what its cards print. */
  onRecut?: (title: { day: string; place: string; takeHome: number }) => void;
  /** Set before `show`: whether this shift's tape makes a reel (the Recut key lights with Share). */
  recutReady = false;
  /** Something covers the statement (the reel): it leaves the keyboard alone. */
  covered = false;

  private readonly root: HTMLDivElement;
  private readonly bodyEl: HTMLElement;
  private readonly meterSide: HTMLElement;
  private readonly slotEl: HTMLElement;
  private readonly headRides: HTMLElement;
  private readonly headHours: HTMLElement;
  private readonly ledEl: HTMLElement;
  private readonly ledSign: HTMLElement;
  private readonly ledNum: HTMLElement;
  private readonly totalPanel: HTMLElement;
  private readonly totalSign: HTMLElement;
  private readonly totalNum: HTMLElement;
  private readonly rateEl: HTMLElement;
  private readonly rateSign: HTMLElement;
  private readonly rateNum: HTMLElement;
  private readonly rateMin: HTMLElement;
  private readonly stampEl: HTMLElement;
  private readonly stampMain: HTMLElement;
  private readonly stampSub: HTMLElement;
  private readonly fineEl: HTMLElement;
  private readonly keptEl: HTMLElement;
  private readonly incidentsEl: HTMLElement;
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
  private readonly tagRides: HTMLElement;
  private readonly tagTake: HTMLElement;
  private readonly lineTag: HTMLElement;
  private readonly srEl: HTMLElement;
  private readonly primary: HTMLButtonElement;
  private readonly secondary: HTMLButtonElement;
  private readonly dailyButton: HTMLButtonElement;
  private readonly boardEl: HTMLElement;
  private readonly boardDay: HTMLElement;
  private readonly signForm: HTMLFormElement;
  private readonly handleInput: HTMLInputElement;
  private readonly boardStatus: HTMLElement;
  private readonly boardList: HTMLOListElement;
  private readonly careerEl: HTMLElement;
  private readonly careerTier: HTMLElement;
  private readonly careerNext: HTMLElement;
  private readonly careerFill: HTMLElement;
  private readonly careerNote: HTMLElement;
  private readonly memoEl: HTMLElement;
  private readonly memoTitle: HTMLElement;
  private readonly memoBody: HTMLElement;
  private readonly memoUnlocks: HTMLUListElement;
  private readonly memoAuto: HTMLElement;
  private readonly memoNotes: HTMLUListElement;
  private readonly memoWatch: HTMLButtonElement;
  private readonly memoOk: HTMLButtonElement;
  private career: Filed | null = null;
  private careerAt = 0;
  private careerStarted = false;
  /** The tier the bar shows (-1 before the first write). */
  private careerTierShown = -1;
  /** Promotions still to show, one memo at a time. */
  private memoQueue: Filed['promotions'] = [];
  private memoFinal = false;
  private memoAt = 0;
  private daily = false;
  private readonly lines: Line[] = [];
  /** The lines that print this shift, in the order they land. */
  private order: Line[] = [];

  private visible = false;
  private reduced = false;
  private openedAt = 0;
  private phase: 'off' | 'tally' | 'done' = 'off';
  private raf = 0;
  private tallyAt = 0;
  private takeAt = 0;
  private rateAt = 0;
  private stampAt = 0;
  private printAt = 0;
  private endAt = 0;
  private takeValue = 0;
  private rateValue = 0;
  private ledCents = 0;
  private ledNeg = false;
  private takeCents = 0;
  private takeNeg = false;
  private rateCents = 0;
  private hitUntil = 0;
  private takeShown = false;
  private rateShown = false;
  private stamped = false;
  private printed = false;
  private bestBar = 0;
  private userScrolled = false;
  private takeBest = false;
  /** What the statement printed, for the shared picture; null before the first shift. */
  private statement: Statement | null = null;
  private readonly shareButton: HTMLButtonElement;
  private readonly shareEl: HTMLElement;
  private readonly shareImg: HTMLImageElement;
  private readonly shareSay: HTMLElement;
  private readonly shareGo: HTMLButtonElement;
  private readonly shareCopy: HTMLButtonElement;
  private shareFormat: ReceiptFormat = matchMedia('(pointer: coarse)').matches ? 'tall' : 'wide';
  /** The pictures drawn for this statement, by shape (dropped when the statement changes). */
  private shareFiles: Partial<Record<ReceiptFormat, { file: File; url: string }>> = {};
  private readonly recutButton: HTMLButtonElement;

  constructor() {
    const style = document.createElement('style');
    style.id = 'st-results-style';
    style.textContent = STYLE;

    this.root = document.createElement('div');
    this.root.id = 'st-results';
    this.root.hidden = true;
    this.root.innerHTML = `
      <section class="st-card" role="dialog" aria-modal="true" aria-labelledby="st-results-title">
        <div class="st-meter">
          <span class="st-meter-led" aria-hidden="true"></span>
          <span class="st-meter-word" aria-hidden="true">SeaTaxi meter</span>
          <span class="st-meter-side" aria-hidden="true">No. 0042 · tallying</span>
          <button class="st-share" type="button" hidden>Share ↗</button>
          <button class="st-share st-recut" type="button" hidden>Recut ▶</button>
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
                <p class="st-head-meta"><span class="st-head-rides"></span><span class="st-head-hours"></span><i class="st-tag" data-tag="rides">New best</i></p>
              </header>

              <div class="st-led">
                <span class="st-led-label">Running take-home</span>
                <span class="st-led-row"><i class="st-led-sign"></i><span class="st-led-cur">$</span><b class="st-led-num">0.00</b></span>
              </div>

              <section class="st-sec" data-sec="earned">
                <h3 class="st-sec-head">Earned</h3>
                <div class="st-line" data-row="fares" data-cost="0">
                  <div class="st-row">
                    <span class="st-key">Fares <small>your cut</small></span>
                    <span class="st-lead"></span>
                    <span class="st-val"><b class="st-num">$0.00</b></span>
                  </div>
                </div>
                <div class="st-line" data-row="tips" data-cost="0">
                  <div class="st-row">
                    <span class="st-key">Tips</span>
                    <span class="st-lead"></span>
                    <span class="st-val"><b class="st-num">$0.00</b></span>
                  </div>
                </div>
                <div class="st-line" data-row="training" data-cost="0">
                  <div class="st-row">
                    <span class="st-key">Training data <small>clips sold</small></span>
                    <span class="st-lead"></span>
                    <span class="st-val"><b class="st-num">$0.00</b><i class="st-tag" data-tag="training">New best</i></span>
                  </div>
                  <p class="st-note" data-note="training"></p>
                </div>
              </section>

              <section class="st-sec" data-sec="costs">
                <h3 class="st-sec-head">Costs</h3>
                <div class="st-line" data-row="lease" data-cost="1">
                  <div class="st-row">
                    <span class="st-key">Vehicle lease</span>
                    <span class="st-lead"></span>
                    <span class="st-val"><b class="st-num">−$0.00</b></span>
                  </div>
                </div>
                <div class="st-line" data-row="charging" data-cost="1">
                  <div class="st-row">
                    <span class="st-key">Charging</span>
                    <span class="st-lead"></span>
                    <span class="st-val"><b class="st-num">−$0.00</b></span>
                  </div>
                </div>
                <div class="st-line" data-row="insurance" data-cost="1">
                  <div class="st-row">
                    <span class="st-key">Insurance</span>
                    <span class="st-lead"></span>
                    <span class="st-val"><b class="st-num">−$0.00</b></span>
                  </div>
                </div>
                <div class="st-line" data-row="deductibles" data-cost="1" hidden>
                  <div class="st-row">
                    <span class="st-key">Licence strikes</span>
                    <span class="st-lead"></span>
                    <span class="st-val"><b class="st-num">−$0.00</b></span>
                  </div>
                  <p class="st-note" data-note="deductibles"></p>
                </div>
                <div class="st-line" data-row="cleaning" data-cost="1" hidden>
                  <div class="st-row">
                    <span class="st-key">Cleaning fees</span>
                    <span class="st-lead"></span>
                    <span class="st-val"><b class="st-num">−$0.00</b></span>
                  </div>
                </div>
                <div class="st-line" data-row="damage" data-cost="1" hidden>
                  <div class="st-row">
                    <span class="st-key">Crash damage</span>
                    <span class="st-lead"></span>
                    <span class="st-val"><b class="st-num">−$0.00</b></span>
                  </div>
                  <p class="st-note" data-note="damage"></p>
                </div>
              </section>

              <div class="st-total">
                <div class="st-total-key">Take-home<i class="st-tag" data-tag="take">New best</i><small>after every cost</small></div>
                <div class="st-total-panel"><i class="st-total-sign"></i><span class="st-total-cur">$</span><b class="st-total-num">0.00</b></div>
                <p class="st-rate"><i class="st-rate-sign"></i><span class="st-rate-cur">$</span><b class="st-rate-num">0.00</b>/h<span class="st-rate-min"> · Seattle minimum wage $<b class="st-rate-min-num">0.00</b>/h</span></p>
                <p class="st-best" aria-live="polite"></p>
              </div>

              <div class="st-career" hidden>
                <div class="st-career-row"><span class="st-career-tier"></span><span class="st-career-next"></span></div>
                <div class="st-career-bar" aria-hidden="true"><i class="st-career-fill"></i></div>
                <p class="st-career-note"></p>
              </div>

              <div class="st-stamp-slot">
                <div class="st-stamp" data-verdict="below" aria-live="polite">
                  <span class="st-stamp-main"></span>
                  <span class="st-stamp-sub"></span>
                </div>
              </div>

              <section class="st-board" hidden>
                <h3 class="st-sec-head">Daily board <small class="st-board-day"></small></h3>
                <form class="st-sign" hidden>
                  <label class="st-sign-label" for="st-handle">Sign this statement for the board</label>
                  <div class="st-sign-row">
                    <input id="st-handle" class="st-handle" maxlength="16" autocomplete="nickname" spellcheck="false" placeholder="your handle" />
                    <button class="st-sign-go" type="submit">Sign</button>
                  </div>
                </form>
                <p class="st-board-status" aria-live="polite"></p>
                <ol class="st-board-list"></ol>
              </section>

              <div class="st-fine-print">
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
                <div class="st-tier-slot">
                  <div class="st-tier" data-tier="probation">
                    <span class="st-tier-name"></span>
                    <span class="st-tier-blurb"></span>
                  </div>
                </div>
                <div class="st-barcode" aria-hidden="true"></div>
                <p class="st-fine" aria-hidden="true">Thank you for driving · keep this statement</p>
              </div>
              <p class="st-sr" aria-live="polite"></p>
            </div>
          </div>
        </div>
        <div class="st-memo" role="alertdialog" aria-modal="true" aria-labelledby="st-memo-title" hidden>
          <div class="st-memo-paper">
            <p class="st-memo-from">SeaTaxi · Partner Success · Memo</p>
            <p class="st-memo-re">Re: your promotion, effective this shift</p>
            <span class="st-memo-stamp">Promoted</span>
            <h3 class="st-memo-title" id="st-memo-title"></h3>
            <p class="st-memo-body"></p>
            <ul class="st-memo-unlocks"></ul>
            <p class="st-memo-auto"></p>
            <ul class="st-memos st-memo-notes"></ul>
            <div class="st-memo-actions">
              <button class="st-memo-watch" type="button" hidden>Watch it drive${key('Enter')}</button>
              <button class="st-memo-ok" type="button">Noted${key('Enter')}</button>
            </div>
          </div>
        </div>
        <div class="st-share-sheet" role="dialog" aria-modal="true" aria-labelledby="st-share-title" hidden>
          <div class="st-share-paper">
            <h3 class="st-share-title" id="st-share-title">Share this statement</h3>
            <div class="st-share-shapes" role="group" aria-label="Picture shape">
              <button type="button" data-format="wide">Link card <small>${RECEIPT_SIZES.wide.width}×${RECEIPT_SIZES.wide.height}</small></button>
              <button type="button" data-format="tall">Phone <small>${RECEIPT_SIZES.tall.width}×${RECEIPT_SIZES.tall.height}</small></button>
            </div>
            <img class="st-share-img" alt="Your shift statement as a picture" />
            <p class="st-share-say"></p>
            <div class="st-share-actions">
              <button class="st-share-go" type="button">Share…</button>
              <button class="st-share-x" type="button">Save + post on X</button>
              <button class="st-share-save" type="button">Save PNG</button>
              <button class="st-share-copy" type="button">Copy</button>
            </div>
            <button class="st-share-done" type="button">Back to the statement${key('Esc')}</button>
          </div>
        </div>
        <div class="st-actions">
          <button class="st-primary" type="button" aria-keyshortcuts="Enter">${SKIP_LABEL}</button>
          <button class="st-secondary" type="button" aria-keyshortcuts="Escape">Free drive${key('Esc')}</button>
          <button class="st-daily" type="button">Play today's shift</button>
        </div>
      </section>`;

    const q = <T extends HTMLElement>(selector: string) => {
      const el = this.root.querySelector<T>(selector);
      if (!el) throw new Error(`results: missing ${selector}`);
      return el;
    };
    this.bodyEl = q('.st-body');
    this.meterSide = q('.st-meter-side');
    this.slotEl = q('.st-slot');
    this.headRides = q('.st-head-rides');
    this.headHours = q('.st-head-hours');
    this.ledEl = q('.st-led');
    this.ledSign = q('.st-led-sign');
    this.ledNum = q('.st-led-num');
    this.totalPanel = q('.st-total-panel');
    this.totalSign = q('.st-total-sign');
    this.totalNum = q('.st-total-num');
    this.rateEl = q('.st-rate');
    this.rateSign = q('.st-rate-sign');
    this.rateNum = q('.st-rate-num');
    this.rateMin = q('.st-rate-min-num');
    this.stampEl = q('.st-stamp');
    this.stampMain = q('.st-stamp-main');
    this.stampSub = q('.st-stamp-sub');
    this.fineEl = q('.st-fine-print');
    this.keptEl = q('.st-kept');
    this.incidentsEl = q('.st-incidents');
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
    this.tagRides = q('.st-head-meta .st-tag');
    this.tagTake = q('.st-total-key .st-tag');
    this.lineTag = q('[data-row="training"] .st-tag');
    this.srEl = q('.st-sr');
    this.primary = q<HTMLButtonElement>('.st-primary');
    this.secondary = q<HTMLButtonElement>('.st-secondary');
    this.careerEl = q('.st-career');
    this.careerTier = q('.st-career-tier');
    this.careerNext = q('.st-career-next');
    this.careerFill = q('.st-career-fill');
    this.careerNote = q('.st-career-note');
    this.memoEl = q('.st-memo');
    this.memoTitle = q('.st-memo-title');
    this.memoBody = q('.st-memo-body');
    this.memoUnlocks = q<HTMLUListElement>('.st-memo-unlocks');
    this.memoAuto = q('.st-memo-auto');
    this.memoNotes = q<HTMLUListElement>('.st-memo-notes');
    this.memoWatch = q<HTMLButtonElement>('.st-memo-watch');
    this.memoOk = q<HTMLButtonElement>('.st-memo-ok');
    this.shareButton = q<HTMLButtonElement>('.st-share');
    this.recutButton = q<HTMLButtonElement>('.st-recut');
    this.recutButton.addEventListener('click', () => {
      const s = this.statement;
      if (s) this.onRecut?.({ day: s.day, place: s.place, takeHome: s.takeHome });
    });
    this.shareEl = q('.st-share-sheet');
    this.shareImg = q<HTMLImageElement>('.st-share-img');
    this.shareSay = q('.st-share-say');
    this.shareGo = q<HTMLButtonElement>('.st-share-go');
    this.shareCopy = q<HTMLButtonElement>('.st-share-copy');
    this.shareButton.addEventListener('click', () => void this.openShare());
    q('.st-share-done').addEventListener('click', () => this.closeShare());
    for (const b of this.shareEl.querySelectorAll<HTMLButtonElement>('[data-format]')) {
      b.addEventListener('click', () => { this.shareFormat = b.dataset.format as ReceiptFormat; void this.openShare(); });
    }
    this.shareGo.addEventListener('click', () => {
      const pic = this.shareFiles[this.shareFormat];
      if (pic && this.statement) void shareFile(pic.file, shareText(this.statement));
    });
    q('.st-share-x').addEventListener('click', () => {
      const pic = this.shareFiles[this.shareFormat];
      if (!pic || !this.statement) return;
      // X takes no file from a link: the picture lands in downloads to attach by hand.
      download(pic.file, pic.file.name);
      postToX(shareText(this.statement));
    });
    q('.st-share-save').addEventListener('click', () => {
      const pic = this.shareFiles[this.shareFormat];
      if (pic) download(pic.file, pic.file.name);
    });
    this.shareCopy.addEventListener('click', async () => {
      const pic = this.shareFiles[this.shareFormat];
      if (!pic || !this.statement) return;
      const what = await copy(pic.file, shareText(this.statement));
      this.shareCopy.textContent = what === 'image' ? 'Copied' : what === 'text' ? 'Copied the text' : 'Copy failed';
    });
    this.memoWatch.addEventListener('click', this.watch);
    this.memoOk.addEventListener('click', () => this.nextMemo());

    for (const el of this.root.querySelectorAll<HTMLElement>('.st-line')) {
      const num = el.querySelector<HTMLElement>('.st-num');
      if (!num) throw new Error(`results: missing the number for ${el.dataset.row ?? 'a line'}`);
      const line: Line = {
        el,
        num,
        note: el.querySelector<HTMLElement>('.st-note'),
        value: 0,
        cost: el.dataset.cost === '1',
        big: false,
        start: 0,
        shown: false,
        cents: -1,
      };
      this.lines.push(line);
    }

    this.primary.addEventListener('click', this.onPrimary);
    this.secondary.addEventListener('click', this.close);
    this.dailyButton = q<HTMLButtonElement>('.st-daily');
    this.boardEl = q('.st-board');
    this.boardDay = q('.st-board-day');
    this.signForm = q<HTMLFormElement>('.st-sign');
    this.handleInput = q<HTMLInputElement>('.st-handle');
    this.boardStatus = q('.st-board-status');
    this.boardList = q<HTMLOListElement>('.st-board-list');
    this.dailyButton.addEventListener('click', () => { this.hide(); this.onDaily?.(); });
    this.signForm.addEventListener('submit', (e) => { e.preventDefault(); this.onSign?.(this.handleInput.value); });
    this.bodyEl.addEventListener('wheel', this.onUserScroll, { passive: true });
    this.bodyEl.addEventListener('touchstart', this.onUserScroll, { passive: true });

    document.head.append(style);
    document.body.append(this.root);
  }

  get open(): boolean {
    return this.visible;
  }

  /** Print the statement for `stats`; returns the take-home it printed. */
  show(stats: ShiftStats): number {
    this.stopTicker();

    const reducedNow = matchMedia(REDUCED_QUERY).matches;
    this.reduced = reducedNow;

    // Sanitise once, up front: everything below derives from these numbers.
    const fares = positive(stats.fares);
    const tips = positive(stats.tips);
    const trainingData = positive(stats.trainingData);
    const clips = Math.round(positive(stats.clips));
    const rides = Math.round(positive(stats.rides));
    const bestStreak = Math.round(positive(stats.bestStreak));
    const shortcuts = Math.round(positive(stats.shortcuts));
    const kept = positive(stats.kept);
    const incidents = Math.round(positive(stats.incidents));
    const incidentData = positive(stats.incidentData);
    const strikes = (stats.strikes ?? []).map(positive);
    const retrainings = Math.round(positive(stats.retrainings));
    const scares = Math.round(positive(stats.scares));
    const scareData = positive(stats.scareData);
    const crashes = Math.round(positive(stats.crashes));
    const hours = positive(stats.hours);
    const minimumWage = positive(stats.minimumWage);

    // `costs` can be absent while the shift HUD is being wired up; a missing block just prints zero.
    const lease = positive(stats.costs?.lease);
    const charging = positive(stats.costs?.charging);
    const insurance = positive(stats.costs?.insurance);
    const deductibles = positive(stats.costs?.fines);
    const cleaning = positive(stats.costs?.cleaning);
    const damage = positive(stats.costs?.damage);

    const gross = fares + tips + trainingData;
    const costTotal = lease + charging + insurance + deductibles + cleaning + damage;
    const takeHome = gross - costTotal;
    const hourly = hours > COST_EPS ? takeHome / hours : 0;
    this.takeValue = takeHome;
    this.rateValue = hourly;

    // Records: the net is the only honest thing to compare between shifts.
    const bests = loadBests();
    const slotBest = bests[stats.slotId] ?? EMPTY_BEST;
    const overallBest = bests.overall ?? EMPTY_BEST;
    this.takeBest = takeHome > slotBest.takeHome + COST_EPS && takeHome > 0;
    this.bestBar = slotBest.takeHome;
    saveBests({
      ...bests,
      [stats.slotId]: {
        takeHome: Math.max(slotBest.takeHome, takeHome),
        rides: Math.max(slotBest.rides, rides),
        trainingData: Math.max(slotBest.trainingData, trainingData),
      },
      overall: {
        takeHome: Math.max(overallBest.takeHome, takeHome),
        rides: Math.max(overallBest.rides, rides),
        trainingData: Math.max(overallBest.trainingData, trainingData),
      },
    });

    // The printed page.
    const verdict = verdictFor(takeHome, hourly, minimumWage);
    this.slotEl.textContent = stats.slotLabel;
    this.headRides.textContent = plural(rides, 'ride', 'rides');
    this.headHours.textContent = hours > COST_EPS ? ` · ${hours.toFixed(1)} h on the clock` : ' · no time on the clock';
    this.meterSide.textContent = 'No. 0042 · tallying';
    this.rateMin.textContent = minimumWage.toFixed(2);
    this.rateEl.classList.toggle('st-under', verdict === 'below');
    this.renderVerdict(verdict, takeHome, hourly, minimumWage, hours);
    this.renderRating(stats.rating);
    this.renderAutonomy(stats.autonomy);
    this.renderCareer(stats.career ?? null);
    const tier = tierFor(takeHome, stats.rating);
    this.renderTier(tier);
    this.renderFinePrint(kept, takeHome, incidents, scares, incidentData + scareData, crashes);
    this.bestLine.textContent = this.takeBest || this.bestBar <= 0
      ? ''
      : `Best take-home in this slot ${money(this.bestBar)}`;
    this.bestLine.classList.remove('on');
    this.srEl.textContent = '';
    this.daily = !!stats.daily;
    this.dailyButton.hidden = this.daily;
    this.boardEl.hidden = !stats.daily;
    this.boardDay.textContent = stats.daily ? `· ${stats.daily.day}` : '';
    this.signForm.hidden = true;
    this.boardStatus.textContent = '';
    this.boardList.replaceChildren();
    this.tagTake.classList.toggle('on', this.takeBest);
    this.tagRides.classList.toggle('on', rides > slotBest.rides && rides > 0);
    this.lineTag.classList.toggle('on', trainingData > slotBest.trainingData + COST_EPS && trainingData > 0);

    // The ledger: which lines print, and what each one says.
    const values: Record<string, number> = {
      fares,
      tips,
      training: trainingData,
      lease,
      charging,
      insurance,
      deductibles,
      cleaning,
      damage,
    };
    const notes: Record<string, string> = {
      training: clips > 0
        ? `${plural(clips, 'clip', 'clips')}${shortcuts > 0 ? ` incl. ${plural(shortcuts, 'route optimization', 'route optimizations')}` : ''}${bestStreak > 1 ? ` · best streak ×${bestStreak}` : ''}`
        : 'no clips sold',
      deductibles: strikes.length > 0
        ? `${plural(strikes.length, 'strike', 'strikes')}: ${strikes.map((f) => (f > 0 ? money(f) : 'warning')).join(' + ')}${retrainings > 0 ? ` · ${plural(retrainings, 'retraining module', 'retraining modules')}` : ''}`
        : '',
      damage: crashes > 0 ? plural(crashes, 'crash', 'crashes') : '',
    };

    for (const line of this.lines) {
      const key = line.el.dataset.row ?? '';
      const value = values[key] ?? 0;
      // Zero lines are noise on a printed statement; the fixed three always print, and so do
      // licence strikes once there is one (a lone warning prints at $0.00).
      const fixed = key === 'lease' || key === 'insurance' || key === 'charging' || (key === 'deductibles' && strikes.length > 0);
      line.value = value;
      line.big = value >= SHAKE_MIN;
      line.start = 0;
      line.shown = false;
      line.cents = -1;
      line.el.hidden = !!line.cost && !fixed && value <= COST_EPS;
      line.el.classList.remove('st-on');
      line.num.textContent = `${line.cost ? '−' : ''}$0.00`;
      const note = line.note;
      if (note) {
        note.textContent = notes[key] ?? '';
        note.classList.remove('st-on');
      }
    }

    // The same page as a picture to share: what printed, line by line.
    const printed = (cost: boolean): Statement['earned'] => this.lines
      .filter((line) => !line.el.hidden && line.cost === cost)
      .map((line) => ({
        label: line.el.querySelector('.st-key')?.firstChild?.textContent?.trim() ?? '',
        note: line.note?.textContent || undefined,
        amount: line.value,
      }));
    this.statement = {
      day: stats.daily?.day ?? new Date().toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }),
      place: stats.place ?? stats.slotLabel, daily: !!stats.daily, rides, hours,
      earned: printed(false), costs: printed(true),
      takeHome, hourly, minimumWage, kept, verdict,
      stamp: this.stampMain.textContent ?? '', stampSub: this.stampSub.textContent ?? '',
      tier: TIERS[tier].label, handle: stats.handle ?? null, rank: null,
    };
    this.dropShareFiles();
    this.shareButton.hidden = true;
    this.recutButton.hidden = true;
    this.shareEl.hidden = true;

    this.totalPanel.classList.remove('st-on', 'st-neg');
    this.totalSign.textContent = '';
    this.totalNum.textContent = '0.00';
    this.rateEl.classList.remove('st-on');
    this.rateSign.textContent = '';
    this.rateNum.textContent = '0.00';
    this.ledEl.classList.remove('st-dip', 'st-shake', 'st-neg');
    this.ledSign.textContent = '';
    this.ledNum.textContent = '0.00';
    this.stampEl.classList.remove('st-slam', 'st-shown');
    this.fineEl.classList.remove('st-on');

    this.ledCents = 0;
    this.ledNeg = false;
    this.takeCents = 0;
    this.takeNeg = false;
    this.rateCents = 0;
    this.hitUntil = 0;
    this.takeShown = false;
    this.rateShown = false;
    this.stamped = false;
    this.printed = false;
    this.userScrolled = false;

    // Schedule: every visible line lands in turn, then the take-home, the rate and the stamp.
    const order = this.lines.filter((line) => !line.el.hidden);
    this.order = order;
    let t = LEAD_MS;
    for (const line of order) {
      line.start = t;
      t += STAGGER_MS;
    }
    const last = order[order.length - 1];
    const lastEnd = last ? last.start + ROLL_MS : LEAD_MS;
    this.takeAt = lastEnd + BREATHE_MS;
    const takeEnd = this.takeAt + TAKE_ROLL_MS;
    this.rateAt = takeEnd + RATE_GAP_MS;
    this.stampAt = this.rateAt + RATE_ROLL_MS + STAMP_GAP_MS;
    this.printAt = this.stampAt + PRINT_GAP_MS;
    this.careerAt = this.takeAt;
    this.endAt = Math.max(this.stampAt + SLAM_MS, this.career ? this.careerAt + CAREER_ROLL_MS : 0);

    this.root.hidden = false;
    this.visible = true;
    this.bodyEl.scrollTop = 0;
    this.meterSide.textContent = 'No. 0042 · tallying';
    this.primary.textContent = SKIP_LABEL;
    ResultsScreen.active = this;
    this.openedAt = performance.now();
    this.primary.focus({ preventScroll: true });

    if (reducedNow) {
      this.settle(true);
      return takeHome;
    }
    this.phase = 'tally';
    this.tallyAt = performance.now();
    this.raf = requestAnimationFrame(this.tick);
    return takeHome;
  }

  /** Show the daily board block: the handle prompt, a status line, or today's top ten and your rank. */
  board(view: BoardView) {
    if (!this.daily) return;
    this.signForm.hidden = view.state !== 'sign';
    this.boardStatus.classList.toggle('st-err', view.state === 'offline' || (view.state === 'sign' && !!view.error));
    this.boardList.replaceChildren();
    if (view.state === 'sign') {
      this.boardStatus.textContent = view.error ?? '2-16 letters, digits, spaces, _ - . This device remembers it.';
      if (this.phase === 'done') this.handleInput.focus({ preventScroll: true });
      return;
    }
    if (this.handleInput === document.activeElement) this.primary.focus({ preventScroll: true });
    if (view.state === 'posting') { this.boardStatus.textContent = `Filing as ${view.handle}…`; return; }
    if (view.state === 'offline') { this.boardStatus.textContent = view.message; return; }
    if (this.statement) {
      // The picture signs itself once the board knows who drove.
      this.statement.handle = view.handle;
      this.statement.rank = view.rank;
      this.dropShareFiles();
      if (!this.shareEl.hidden) void this.openShare();
    }
    this.boardStatus.textContent = view.best
      ? `Filed as ${view.handle}: #${view.rank} today.`
      : `Filed as ${view.handle}. Your better shift today keeps you at #${view.rank}; this one took home ${money(view.score)}.`;
    const row = (rank: number, handle: string, score: number, me: boolean) => {
      const li = document.createElement('li');
      li.className = me ? 'st-row st-me' : 'st-row';
      const key = document.createElement('span');
      key.className = 'st-key';
      const no = document.createElement('b');
      no.textContent = `${rank}`;
      key.append(no, ` ${handle}`);
      const lead = document.createElement('span');
      lead.className = 'st-lead';
      const val = document.createElement('span');
      val.className = 'st-val';
      val.textContent = money(score);
      li.append(key, lead, val);
      return li;
    };
    const rows = view.entries.map((e) => row(e.rank, e.handle, e.score, e.rank === view.rank && e.handle === view.handle));
    const last = view.entries.at(-1)?.rank ?? 0;
    if (view.best && view.rank > last) {
      const gap = document.createElement('li');
      gap.className = 'st-gap';
      gap.textContent = '⋯';
      rows.push(gap, row(view.rank, view.handle, view.score, true));
    }
    this.boardList.replaceChildren(...rows);
  }

  /** The share sheet: the picture in the chosen shape (drawn once per statement and shape), and the ways out. */
  private async openShare() {
    const s = this.statement;
    if (!s) return;
    const opening = this.shareEl.hidden;
    this.shareEl.hidden = false;
    for (const b of this.shareEl.querySelectorAll<HTMLButtonElement>('[data-format]')) b.setAttribute('aria-pressed', String(b.dataset.format === this.shareFormat));
    this.shareCopy.textContent = 'Copy';
    this.shareSay.textContent = `“${shareText(s)}”`;
    const format = this.shareFormat;
    let pic = this.shareFiles[format];
    if (!pic) {
      this.shareImg.removeAttribute('src');
      await loadShareFonts();
      const blob = await toBlob(drawReceipt(s, format));
      if (this.statement !== s) return;
      pic = this.shareFiles[format] ??= { file: new File([blob], fileName(`statement-${format}`, 'png'), { type: 'image/png' }), url: URL.createObjectURL(blob) };
    }
    if (this.shareFormat !== format || this.shareEl.hidden) return;
    this.shareImg.src = pic.url;
    this.shareGo.hidden = !canShareFile(pic.file);
    if (opening) (this.shareGo.hidden ? this.shareEl.querySelector<HTMLButtonElement>('.st-share-x')! : this.shareGo).focus({ preventScroll: true });
  }

  private closeShare() {
    this.shareEl.hidden = true;
    this.shareButton.focus({ preventScroll: true });
  }

  private dropShareFiles() {
    for (const pic of Object.values(this.shareFiles)) URL.revokeObjectURL(pic.url);
    this.shareFiles = {};
  }

  hide() {
    if (!this.visible) return;
    this.visible = false;
    if (ResultsScreen.active === this) ResultsScreen.active = null;
    this.stopTicker();
    this.phase = 'off';
    this.root.hidden = true;
    this.memoEl.hidden = true;
    this.memoQueue = [];
    this.shareEl.hidden = true;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && this.root.contains(focused)) focused.blur();
  }

  private stopTicker() {
    if (!this.raf) return;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  /** One frame of the tally: land new lines, roll the numbers, drive the running total. */
  private frame(t: number) {
    let earned = 0;
    let spent = 0;
    for (const line of this.order) {
      if (t < line.start) continue;
      if (!line.shown) this.land(line, t);
      const p = t - line.start >= ROLL_MS ? 1 : (t - line.start) / ROLL_MS;
      const value = line.value * (1 - (1 - p) ** 3);
      this.writeMoney(line, value);
      if (line.cost) spent += value;
      else earned += value;
    }
    this.writeLed(earned - spent);

    if (this.hitUntil > 0 && t >= this.hitUntil) {
      this.hitUntil = 0;
      this.ledEl.classList.remove('st-dip', 'st-shake');
    }

    if (t >= this.takeAt) {
      if (!this.takeShown) {
        this.takeShown = true;
        this.totalPanel.classList.add('st-on');
        this.bestLine.classList.add('on');
        this.onTick?.('total');
        this.reveal(this.totalPanel);
      }
      const p = Math.min(1, (t - this.takeAt) / TAKE_ROLL_MS);
      this.writeTotal(this.takeValue * (1 - (1 - p) ** 3));
    }

    if (t >= this.rateAt) {
      if (!this.rateShown) {
        this.rateShown = true;
        this.rateEl.classList.add('st-on');
        this.reveal(this.rateEl);
      }
      const p = Math.min(1, (t - this.rateAt) / RATE_ROLL_MS);
      this.writeRate(this.rateValue * (1 - (1 - p) ** 3));
    }

    if (t >= this.printAt && !this.printed) {
      this.printed = true;
      this.fineEl.classList.add('st-on');
    }

    if (t >= this.stampAt && !this.stamped) {
      this.stamped = true;
      this.stampEl.classList.add('st-slam');
      this.onTick?.('stamp');
      this.reveal(this.stampEl);
    }

    if (this.career && t >= this.careerAt) {
      if (!this.careerStarted) {
        this.careerStarted = true;
        this.careerEl.classList.add('st-on');
        this.reveal(this.careerEl);
      }
      const p = Math.min(1, (t - this.careerAt) / CAREER_ROLL_MS);
      this.writeCareer(this.career.before + (this.career.after - this.career.before) * (1 - (1 - p) ** 3));
    }
  }

  private land(line: Line, t: number) {
    line.shown = true;
    line.el.classList.add('st-on');
    line.note?.classList.add('st-on');
    this.onTick?.(line.cost ? 'cost' : 'income');
    if (line.cost) {
      this.hitUntil = t + HIT_MS;
      this.ledEl.classList.add('st-dip');
      if (line.big) this.ledEl.classList.add('st-shake');
    }
    this.reveal(line.el);
  }

  private tick = () => {
    if (this.phase !== 'tally') return;
    const t = performance.now() - this.tallyAt;
    this.frame(t);
    if (t >= this.endAt) {
      this.settle(false);
      return;
    }
    this.raf = requestAnimationFrame(this.tick);
  };

  /** Final values, every line printed, and the stamp. Also the whole screen on a skip. */
  private settle(skipped: boolean) {
    this.phase = 'done';
    this.stopTicker();
    for (const line of this.order) {
      if (!line.shown) {
        line.shown = true;
        line.el.classList.add('st-on');
        line.note?.classList.add('st-on');
      }
      this.writeMoney(line, line.value);
    }
    this.writeLed(this.takeValue);
    this.writeTotal(this.takeValue);
    this.writeRate(this.rateValue);
    if (!this.takeShown) {
      this.takeShown = true;
      this.totalPanel.classList.add('st-on');
    }
    this.bestLine.classList.add('on');
    if (!this.rateShown) {
      this.rateShown = true;
      this.rateEl.classList.add('st-on');
    }
    if (!this.printed) {
      this.printed = true;
      this.fineEl.classList.add('st-on');
    }
    this.ledEl.classList.remove('st-dip', 'st-shake');
    this.stampEl.classList.remove('st-slam', 'st-shown');
    this.stampEl.classList.add(this.reduced ? 'st-shown' : 'st-slam');
    this.reveal(this.stampEl);
    this.meterSide.textContent = 'No. 0042 · printed';
    this.shareButton.hidden = false;
    this.recutButton.hidden = !this.recutReady || !this.onRecut;
    this.primary.textContent = this.daily ? DAILY_RESTART_LABEL : RESTART_LABEL;
    if (!this.signForm.hidden) this.handleInput.focus({ preventScroll: true });
    this.srEl.textContent = this.summary();
    if (this.career) {
      this.careerStarted = true;
      this.careerEl.classList.add('st-on');
      this.writeCareer(this.career.after);
      if (this.career.promotions.length) {
        this.memoQueue = [...this.career.promotions];
        this.nextMemo();
      }
    }
    if (skipped && !this.reduced) this.onTick?.('stamp');
  }

  private summary(): string {
    const rate = this.rateValue;
    const verdict = this.stampMain.textContent ?? '';
    return `Take-home ${money(this.takeValue)}${this.takeValue < 0 ? '' : `, ${money(rate)} an hour`}. ${verdict}.`;
  }

  /** Keep the newest line in view without touching any scroll container above the paper. */
  private reveal(el: HTMLElement) {
    if (this.userScrolled) return;
    const body = this.bodyEl;
    const view = body.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    if (box.bottom > view.bottom) body.scrollTop += box.bottom - view.bottom + 6;
    else if (box.top < view.top) body.scrollTop -= view.top - box.top + 6;
  }

  private writeMoney(line: Line, value: number) {
    const cents = Math.round(value * 100);
    if (cents === line.cents) return;
    line.cents = cents;
    line.num.textContent = `${line.cost ? '−' : ''}$${(Math.abs(cents) / 100).toFixed(2)}`;
  }

  private writeLed(value: number) {
    const cents = Math.round(value * 100);
    if (cents === this.ledCents) return;
    this.ledCents = cents;
    const neg = cents < 0;
    if (neg !== this.ledNeg) {
      this.ledNeg = neg;
      this.ledEl.classList.toggle('st-neg', neg);
      this.ledSign.textContent = neg ? '-' : '';
    }
    this.ledNum.textContent = (Math.abs(cents) / 100).toFixed(2);
  }

  private writeTotal(value: number) {
    const cents = Math.round(value * 100);
    if (cents === this.takeCents) return;
    this.takeCents = cents;
    const neg = cents < 0;
    if (neg !== this.takeNeg) {
      this.takeNeg = neg;
      this.totalPanel.classList.toggle('st-neg', neg);
      this.totalSign.textContent = neg ? '-' : '';
    }
    this.totalNum.textContent = (Math.abs(cents) / 100).toFixed(2);
  }

  private writeRate(value: number) {
    const cents = Math.round(value * 100);
    if (cents === this.rateCents) return;
    this.rateCents = cents;
    this.rateSign.textContent = cents < 0 ? '-' : '';
    this.rateNum.textContent = (Math.abs(cents) / 100).toFixed(2);
  }

  private renderVerdict(verdict: VerdictId, takeHome: number, hourly: number, minimumWage: number, hours: number) {
    // Minimum wage here is a comparison, so say by how much you missed it.
    const short = minimumWage * hours - takeHome;
    let main = 'Above minimum wage';
    let sub = 'Under review. Nobody drives like this twice.';
    if (verdict === 'paid') {
      main = 'You paid to work';
      sub = `Take-home ${money(takeHome)}. The lease is paid before you are.`;
    } else if (verdict === 'below') {
      main = 'Below minimum wage';
      sub = short > COST_EPS
        ? `${money(short)} short of Seattle minimum wage.`
        : `${money(hourly)}/h against Seattle minimum wage.`;
    }
    this.stampEl.dataset.verdict = verdict;
    this.stampMain.textContent = main;
    this.stampSub.textContent = sub;
  }

  private renderFinePrint(kept: number, takeHome: number, incidents: number, scares: number, footage: number, crashes: number) {
    const more = kept > takeHome + COST_EPS && takeHome >= 0;
    this.keptEl.innerHTML = `SeaTaxi kept <b>${money(kept)}</b>${more ? ' · more than you took home' : ''}`;
    const jumped = incidents + scares;
    this.incidentsEl.hidden = jumped <= 0 && crashes <= 0;
    const parts: string[] = [];
    if (jumped > 0) {
      parts.push(`${plural(jumped, 'person', 'people')} jumped clear (${incidents} on you) and generated <b>${money(footage)}</b> of training data for SeaTaxi`);
    }
    if (crashes > 0) parts.push(`${plural(crashes, 'crash', 'crashes')} on the record`);
    this.incidentsEl.innerHTML = parts.join(' · ');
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
    this.tierName.textContent = t.label;
    this.tierBlurb.textContent = t.blurb;
  }

  private renderCareer(career: Filed | null) {
    this.career = career;
    this.careerEl.hidden = !career;
    this.careerEl.classList.remove('st-on', 'st-up');
    this.careerStarted = false;
    this.careerTierShown = -1;
    this.memoQueue = [];
    this.memoEl.hidden = true;
    if (!career) return;
    const c = career.credit;
    const parts = [`take-home ${money(c.takeHome)}`, `training data ${money(c.trainingData)}`];
    if (c.bonus > 0) parts.push(`clean shift ${money(c.bonus)}`);
    this.careerNote.textContent = c.total > 0
      ? `Contribution +${Math.round(c.total).toLocaleString('en-US')}: ${parts.join(' + ')}`
      : 'Contribution +0: a losing shift adds nothing to the file. It takes nothing away either.';
    this.writeCareer(career.before);
  }

  /** The bar at `points` of lifetime contribution: the tier, how far into it, and what is next. */
  private writeCareer(points: number) {
    const tier = tierAt(points);
    const here = CAREER_TIERS[tier];
    const next = CAREER_TIERS[tier + 1];
    this.careerFill.style.width = `${(next ? (points - here.at) / (next.at - here.at) : 1) * 100}%`;
    const shown = Math.floor(points).toLocaleString('en-US');
    this.careerNext.textContent = next ? `${shown} / ${next.at.toLocaleString('en-US')} to ${next.name}` : `${shown} · top of the ladder`;
    if (tier === this.careerTierShown) return;
    if (this.careerTierShown >= 0 && tier > this.careerTierShown) {
      this.careerEl.classList.remove('st-up');
      void this.careerEl.offsetWidth; // restart the flash
      this.careerEl.classList.add('st-up');
      this.onTick?.('promotion');
    }
    this.careerTierShown = tier;
    this.careerTier.textContent = here.name;
  }

  /** The next promotion memo, or back to the statement when there are none left. */
  private nextMemo() {
    const promotion = this.memoQueue.shift();
    if (!promotion) {
      this.memoEl.hidden = true;
      this.primary.focus({ preventScroll: true });
      return;
    }
    const tier = CAREER_TIERS[promotion.tier];
    const { before, after, memos } = promotion.autonomy;
    this.memoFinal = promotion.tier === CAREER_TIERS.length - 1;
    this.memoEl.toggleAttribute('data-final', this.memoFinal);
    this.memoTitle.textContent = tier.name;
    this.memoBody.textContent = tier.memo;
    this.memoUnlocks.replaceChildren(...tier.unlocks.map((id) => {
      const unlock = UNLOCKS[id];
      const li = document.createElement('li');
      const name = document.createElement('b');
      name.textContent = unlock.name;
      li.append(name, unlock.what);
      if (unlock.perk) {
        const note = document.createElement('i');
        note.textContent = ' Free shifts only: the daily shift runs the standard loadout.';
        li.append(note);
      }
      return li;
    }));
    this.memoAuto.innerHTML = `Fleet autonomy <b>${before.toFixed(2)}% → ${after.toFixed(2)}%</b>${this.memoFinal ? ' · full autonomy' : ' · your data, in the fleet'}`;
    this.memoNotes.replaceChildren(...memos.map((memo) => {
      const li = document.createElement('li');
      li.textContent = memo;
      return li;
    }));
    this.memoWatch.hidden = !this.memoFinal || !this.onWatch;
    this.memoOk.textContent = this.memoWatch.hidden ? `Noted${key('Enter')}` : `Later${key('Esc')}`;
    // A fresh memo slides in again.
    this.memoEl.hidden = true;
    void this.memoEl.offsetWidth;
    this.memoEl.hidden = false;
    this.memoAt = performance.now();
    (this.memoWatch.hidden ? this.memoOk : this.memoWatch).focus({ preventScroll: true });
  }

  private readonly watch = () => {
    this.hide();
    this.onWatch?.();
  };

  private readonly onUserScroll = () => {
    this.userScrolled = true;
  };

  private readonly onPrimary = () => {
    if (this.phase === 'tally') this.skip();
    else this.restart();
  };

  private skip() {
    if (this.phase !== 'tally') return;
    this.settle(true);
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
    if (!this.visible || this.covered) return;
    // The share sheet takes Escape (back to the statement); its own buttons take Enter.
    if (!this.shareEl.hidden) {
      if (e.code !== 'Enter' && e.code !== 'Escape') return;
      e.stopImmediatePropagation();
      if (e.code === 'Escape') {
        e.preventDefault();
        if (!e.repeat) this.closeShare();
      }
      return;
    }
    // A promotion memo takes Enter (its main button) and Escape (dismiss) first.
    if (!this.memoEl.hidden) {
      if (e.code !== 'Enter' && e.code !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) return;
      if (e.code === 'Escape') this.nextMemo();
      else if (performance.now() - this.memoAt >= MEMO_ARM_MS) {
        if (this.memoFinal && !this.memoWatch.hidden) this.watch();
        else this.nextMemo();
      }
      return;
    }
    // Enter in the handle field signs the statement; it does not start a shift.
    if (e.target === this.handleInput && e.code === 'Enter') {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) this.signForm.requestSubmit();
      return;
    }
    if (e.code !== 'Enter' && e.code !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat) return;
    if (e.code === 'Escape') {
      this.close();
      return;
    }
    // The tally can be skipped at any time; restarting waits for the arm delay.
    if (this.phase === 'tally') {
      this.skip();
      return;
    }
    if (performance.now() - this.openedAt < ENTER_ARM_MS) return;
    if (document.activeElement === this.secondary) this.close();
    else if (this.phase === 'done') this.restart();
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
