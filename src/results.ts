/**
 * The end-of-shift results screen: what you made, what SeaTaxi kept, how the platform grades
 * you, and the two buttons that start the next loop. Self-contained — it creates its own
 * overlay, its own stylesheet, and owns nothing else on the page.
 */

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

const STYLE = `
  #st-results {
    position: fixed; inset: 0; z-index: 900; display: grid; place-items: center;
    box-sizing: border-box; padding: 12px; pointer-events: auto;
    background: radial-gradient(120% 90% at 50% 50%, rgba(5, 12, 15, 0.24) 0%, rgba(4, 8, 11, 0.52) 100%);
    font-family: system-ui, -apple-system, "Segoe UI", sans-serif; color: #eaf3f3;
    animation: st-results-in 180ms ease both;
  }
  #st-results[hidden] { display: none; }
  #st-results [hidden] { display: none !important; }
  #st-results .st-card {
    display: flex; flex-direction: column; width: min(520px, 100%); box-sizing: border-box;
    max-height: calc(100vh - 24px); max-height: calc(100dvh - 24px);
    background: rgba(16, 22, 28, 0.82); border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 14px; box-shadow: 0 18px 50px rgba(0, 0, 0, 0.45);
    backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px); overflow: hidden;
    animation: st-card-in 240ms cubic-bezier(0.2, 0.9, 0.3, 1) both;
  }
  #st-results .st-body {
    min-height: 0; padding: 20px 22px 6px; overflow-y: auto;
    scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, 0.22) transparent;
  }
  #st-results .st-body::-webkit-scrollbar { width: 8px; }
  #st-results .st-body::-webkit-scrollbar-track { background: transparent; }
  #st-results .st-body::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.18); border-radius: 4px;
  }
  #st-results .st-title {
    margin: 0; font-size: 28px; font-weight: 800; letter-spacing: 0.01em; line-height: 1.15;
  }
  #st-results .st-slot {
    margin: 3px 0 0; font-size: 11px; font-weight: 700; letter-spacing: 0.12em;
    text-transform: uppercase; color: #7fb3b0;
  }
  #st-results .st-rows { display: flex; flex-direction: column; gap: 5px; margin-top: 14px; }
  #st-results .st-row {
    display: flex; align-items: baseline; justify-content: space-between; gap: 16px;
    font-size: 13.5px; line-height: 1.5;
  }
  #st-results .st-key { color: #d1ece9; font-weight: 600; }
  #st-results .st-key small {
    margin-left: 4px; color: #7f9a98; font-size: 10.5px; font-weight: 600;
    letter-spacing: 0.06em; text-transform: uppercase;
  }
  #st-results .st-val {
    display: inline-flex; align-items: baseline; justify-content: flex-end; gap: 8px;
    font-weight: 700; font-variant-numeric: tabular-nums;
  }
  #st-results .st-num { font-style: normal; font-variant-numeric: tabular-nums; }
  #st-results .st-money .st-num { color: #ffd23f; }
  #st-results .st-note {
    margin: 0 0 1px; font-size: 11px; color: #6f9b98; text-align: right;
    font-variant-numeric: tabular-nums;
  }
  #st-results .st-total {
    display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
    margin-top: 7px; padding-top: 10px; border-top: 1px solid rgba(255, 255, 255, 0.1);
  }
  #st-results .st-total-key {
    font-size: 11px; font-weight: 800; letter-spacing: 0.18em; text-transform: uppercase;
    color: #7fb3b0;
  }
  #st-results .st-total-val {
    display: inline-flex; align-items: baseline; gap: 8px;
    font-size: 34px; font-weight: 900; line-height: 1.1; color: #ffd23f;
    font-variant-numeric: tabular-nums; text-shadow: 0 2px 0 rgba(0, 0, 0, 0.35);
  }
  #st-results .st-best {
    min-height: 16px; margin: 2px 0 0; font-size: 11px; color: #8fa7a5;
    text-align: right; font-variant-numeric: tabular-nums; opacity: 0;
    transition: opacity 220ms ease;
  }
  #st-results .st-best.on { opacity: 1; }
  #st-results .st-tag {
    display: inline-block; padding: 0 5px; border: 1px solid rgba(255, 210, 63, 0.5);
    border-radius: 4px; font-style: normal; font-size: 9px; font-weight: 800;
    letter-spacing: 0.14em; line-height: 1.6; color: #ffd23f; opacity: 0;
    transform: translateY(2px); transition: opacity 160ms ease, transform 160ms ease;
  }
  #st-results .st-tag.on { opacity: 1; transform: none; animation: st-new-best 1.6s ease-in-out infinite; }
  #st-results .st-tier-slot { margin-top: 12px; padding: 0 4px; overflow: hidden; }
  #st-results .st-tier {
    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;
    min-height: 66px; padding: 7px 14px; box-sizing: border-box;
    border: 2px solid currentColor; border-radius: 10px; text-align: center;
    color: #c3d0d6; opacity: 0; transform: scale(2) rotate(-8deg); transform-origin: 50% 60%;
  }
  #st-results .st-tier[data-tier="platinum"] { color: #e6f4f2; }
  #st-results .st-tier[data-tier="gold"] { color: #ffd23f; }
  #st-results .st-tier[data-tier="silver"] { color: #c3d0d6; }
  #st-results .st-tier[data-tier="bronze"] { color: #d18b5b; }
  #st-results .st-tier[data-tier="probation"] { color: #f2b33d; }
  #st-results .st-tier[data-tier="deactivated"] { color: #ff8a7a; }
  #st-results .st-tier.st-shown { opacity: 1; transform: none; }
  #st-results .st-tier.st-slam { animation: st-slam ${SLAM_MS}ms cubic-bezier(0.2, 0.9, 0.25, 1.1) both; }
  #st-results .st-tier-name {
    font-size: 17px; font-weight: 900; letter-spacing: 0.12em; text-transform: uppercase;
    line-height: 1.2;
  }
  #st-results .st-tier-blurb {
    max-width: 46ch; color: #9fb6b4; font-size: 11.5px; font-weight: 500; line-height: 1.35;
  }
  #st-results .st-kept, #st-results .st-incidents {
    margin: 10px 0 0; font-size: 11.5px; color: #9fb6b4; font-variant-numeric: tabular-nums;
  }
  #st-results .st-incidents { color: #c9a09a; }
  #st-results .st-rating {
    display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: 11.5px;
    color: #9fb6b4; font-variant-numeric: tabular-nums;
  }
  #st-results .st-stars {
    position: relative; display: inline-block; font-size: 14px; letter-spacing: 2px;
    line-height: 1; color: rgba(255, 255, 255, 0.2); white-space: nowrap;
  }
  #st-results .st-stars-base::before, #st-results .st-stars-fill::before { content: "★★★★★"; }
  #st-results .st-stars-fill {
    position: absolute; inset: 0; width: 0%; overflow: hidden; color: #ffd23f; white-space: nowrap;
  }
  #st-results .st-auto {
    margin-top: 10px; padding-top: 9px; border-top: 1px solid rgba(255, 255, 255, 0.08);
    font-size: 11.5px; color: #9fb6b4; font-variant-numeric: tabular-nums;
  }
  #st-results .st-auto-line { margin: 0; }
  #st-results .st-auto-num { color: #1fb5a8; font-weight: 700; }
  #st-results .st-auto-delta { color: #7f9a98; }
  #st-results .st-memos {
    margin: 5px 0 0; padding-left: 16px; color: #7f9a98; font-size: 10.5px; line-height: 1.4;
  }
  #st-results .st-memos li { margin-top: 3px; }
  #st-results .st-actions {
    display: flex; gap: 10px; padding: 12px 22px 16px;
    border-top: 1px solid rgba(255, 255, 255, 0.1); background: rgba(11, 17, 21, 0.55);
  }
  #st-results .st-actions button {
    flex: 1 1 0; min-height: 38px; padding: 8px 10px; border-radius: 9px;
    font: inherit; font-size: 13px; font-weight: 800; cursor: pointer;
  }
  #st-results .st-primary { background: #1fb5a8; border: 1px solid #1fb5a8; color: #05201d; }
  #st-results .st-primary:hover { background: #27c7b9; }
  #st-results .st-secondary { background: transparent; border: 1px solid rgba(255, 255, 255, 0.24); color: #d1ece9; }
  #st-results .st-secondary:hover { background: rgba(255, 255, 255, 0.07); }
  #st-results .st-actions button:focus-visible { outline: 3px solid #ffd23f; outline-offset: 2px; }
  @keyframes st-results-in { from { opacity: 0; } to { opacity: 1; } }
  @keyframes st-card-in { from { opacity: 0; transform: translateY(8px) scale(0.985); } to { opacity: 1; transform: none; } }
  @keyframes st-slam {
    0% { opacity: 0; transform: scale(2) rotate(-8deg); }
    55% { opacity: 1; transform: scale(0.94) rotate(1.4deg); }
    70% { transform: scale(1.03) rotate(-0.5deg) translateX(-2px); }
    78% { transform: scale(1) rotate(0deg) translateX(2px); }
    84% { transform: translateX(-1.5px); }
    90% { transform: translateX(1px); }
    100% { opacity: 1; transform: none; }
  }
  @keyframes st-new-best {
    0%, 100% { box-shadow: 0 0 0 0 rgba(255, 210, 63, 0); }
    50% { box-shadow: 0 0 10px 1px rgba(255, 210, 63, 0.5); }
  }
  @media (max-height: 560px) {
    #st-results .st-body { padding: 14px 18px 4px; }
    #st-results .st-title { font-size: 23px; }
    #st-results .st-rows { margin-top: 8px; gap: 3px; }
    #st-results .st-total-val { font-size: 28px; }
    #st-results .st-tier-slot { margin-top: 8px; }
    #st-results .st-tier { min-height: 54px; padding: 5px 12px; }
    #st-results .st-tier-name { font-size: 15px; }
    #st-results .st-tier-blurb { font-size: 10.5px; }
    #st-results .st-kept, #st-results .st-incidents, #st-results .st-rating,
    #st-results .st-auto { font-size: 11px; }
    #st-results .st-memos { font-size: 10px; }
    #st-results .st-actions { padding: 9px 18px 12px; }
  }
  @media (max-width: 400px) {
    #st-results .st-actions { flex-direction: column; }
  }
  @media (prefers-reduced-motion: reduce) {
    #st-results, #st-results .st-card, #st-results .st-tier { animation: none; }
    #st-results .st-tier { opacity: 1; transform: none; }
    #st-results .st-tag, #st-results .st-best { transition: none; }
    #st-results .st-tag.on { animation: none; }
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
        <div class="st-body">
          <h2 class="st-title" id="st-results-title">Shift complete</h2>
          <p class="st-slot"></p>
          <div class="st-rows">
            <div class="st-row">
              <span class="st-key">Rides</span>
              <span class="st-val"><b class="st-num" data-row="rides">0</b><i class="st-tag" data-tag="rides">NEW BEST</i></span>
            </div>
            <div class="st-row">
              <span class="st-key">Fares <small>your cut</small></span>
              <span class="st-val st-money"><b class="st-num" data-row="fares">$0.00</b></span>
            </div>
            <div class="st-row">
              <span class="st-key">Tips</span>
              <span class="st-val st-money"><b class="st-num" data-row="tips">$0.00</b></span>
            </div>
            <div class="st-row">
              <span class="st-key">Edge-case bounties</span>
              <span class="st-val st-money"><b class="st-num" data-row="bounties">$0.00</b><i class="st-tag" data-tag="bounties">NEW BEST</i></span>
            </div>
            <p class="st-note"></p>
            <div class="st-total">
              <span class="st-total-key">Total</span>
              <span class="st-total-val"><b class="st-num" data-row="total">$0.00</b><i class="st-tag" data-tag="total">NEW BEST</i></span>
            </div>
            <p class="st-best" aria-live="polite"></p>
          </div>
          <div class="st-tier-slot">
            <div class="st-tier" data-tier="probation" aria-live="polite">
              <span class="st-tier-name"></span>
              <span class="st-tier-blurb"></span>
            </div>
          </div>
          <p class="st-kept"></p>
          <p class="st-incidents" hidden></p>
          <div class="st-rating">
            <span class="st-stars" aria-hidden="true"><span class="st-stars-base"></span><span class="st-stars-fill"></span></span>
            <span class="st-rating-text"></span>
          </div>
          <div class="st-auto" hidden>
            <p class="st-auto-line">SeaTaxi autonomy <b class="st-auto-num"></b> <span class="st-auto-delta"></span></p>
            <ul class="st-memos"></ul>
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
      this.bestLine.textContent = `Best: ${money(this.bestBar)}`;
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
