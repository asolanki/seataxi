import { CLEAN_BONUS, liveryUnlocked, tierAt, UNLOCK_LIST, type DriverFile } from './career';
import { TIP_SHARE } from './fares';
import { CAREER_TIERS, DRIVER_COSTS, LIVERIES, type LiveryId } from './lore';
import { COARSE_POINTER } from './perf';
import { BOUNTIES, MAX_MULTIPLIER, STREAK_WINDOW, type BountyRule } from './stunts';

/**
 * Pause menu, like a game's: a short list (Resume, Change neighbourhood, Today's shift, Career,
 * Settings, What pays, What it costs you, Challenges, Controls, Credits, and Clock out during a shift); each item opens
 * one panel. Esc (or the Menu button) opens it and closes it; inside a panel Esc goes back to the
 * list. Arrow keys move between items. The game is paused while it's open. Settings persist in
 * localStorage.
 */

/** The daily panel's card: what today's shift is (see daily.ts). */
export interface DailyCard {
  date: string;
  start: string;
  slot: string;
  weather: string;
  theme: string;
  /** Why it can't start right now (a shift is running), or null. */
  blocked: string | null;
}

/** The daily panel's board: loading, offline, or today's top rows (score in dollars). */
export type DailyBoard =
  | { state: 'loading' }
  | { state: 'offline'; message: string }
  | { state: 'ready'; me: string | null; entries: { rank: number; handle: string; score: number }[] };

export type Quality = 'auto' | 'high' | 'balanced' | 'low' | 'phone';

export interface Settings {
  quality: Quality;
  /** 0..1 */
  volume: number;
  /** Race the ghost of your best run in the timed challenges. */
  ghost: boolean;
}

const STORAGE_KEY = 'seataxi.settings';
const DEFAULTS: Settings = { quality: 'auto', volume: 0.8, ghost: true };

/** Auto picks the render tier from the device (perf.ts); Phone is that tier for a phone, selectable anywhere. */
const QUALITY_LABELS: Record<Quality, string> = {
  auto: COARSE_POINTER ? 'Auto (phone-tuned, 60 fps)' : 'Auto (holds 120 fps)',
  high: 'High',
  balanced: 'Balanced',
  low: 'Low',
  phone: 'Phone (smooth)',
};

function load(): Settings {
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<Settings>;
    return {
      quality: s.quality && s.quality in QUALITY_LABELS ? s.quality : DEFAULTS.quality,
      volume: typeof s.volume === 'number' ? Math.min(1, Math.max(0, s.volume)) : DEFAULTS.volume,
      ghost: typeof s.ghost === 'boolean' ? s.ghost : DEFAULTS.ghost,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export class Menu {
  readonly settings = load();
  onChange?: (settings: Settings) => void;
  /** A panel opened; the challenge board uses it to refresh its bests. */
  onPanel?: (panel: string) => void;
  /** 'Play today's shift' in the daily panel. */
  onDailyPlay?: () => void;
  /** A livery picked in the career panel. */
  onLivery?: (id: LiveryId) => void;
  /** 'Watch your replacement drive' in the career panel (the top tier). */
  onLap?: () => void;
  private readonly root = document.getElementById('menu')!;
  private readonly button = document.getElementById('menu-toggle') as HTMLButtonElement;
  private readonly title = this.root.querySelector('#menu-title')!;
  private readonly back = this.root.querySelector<HTMLButtonElement>('.menu-back')!;
  private readonly list = this.root.querySelector<HTMLElement>('.menu-list')!;
  private readonly panels = [...this.root.querySelectorAll<HTMLElement>('.menu-panel')];
  /** The item whose panel is open, to return focus to it on Back. */
  private from: HTMLButtonElement | null = null;
  private readonly dailyPlay = this.root.querySelector<HTMLButtonElement>('#daily-play')!;
  private readonly dailyStatus = this.root.querySelector<HTMLElement>('#daily-board-status')!;
  private readonly dailyBoard = this.root.querySelector<HTMLOListElement>('#daily-board')!;
  private readonly career = this.root.querySelector<HTMLElement>('#career')!;
  private readonly careerItem = this.root.querySelector<HTMLElement>('#career-item')!;

  /** `blocked()` is true while something else owns Esc (the full map). */
  constructor(private readonly blocked: () => boolean) {
    const quality = this.root.querySelector<HTMLSelectElement>('#quality')!;
    for (const [value, label] of Object.entries(QUALITY_LABELS)) quality.add(new Option(label, value));
    quality.value = this.settings.quality;
    quality.addEventListener('change', () => this.set({ quality: quality.value as Quality }));

    const volume = this.root.querySelector<HTMLInputElement>('#volume')!;
    volume.value = String(Math.round(this.settings.volume * 100));
    volume.addEventListener('input', () => this.set({ volume: Number(volume.value) / 100 }));

    const ghost = this.root.querySelector<HTMLInputElement>('#ghost')!;
    ghost.checked = this.settings.ghost;
    ghost.addEventListener('change', () => this.set({ ghost: ghost.checked }));

    this.root.querySelector('#resume')!.addEventListener('click', () => this.close());
    this.dailyPlay.addEventListener('click', () => this.onDailyPlay?.());
    this.career.addEventListener('click', (e) => {
      const button = (e.target as HTMLElement).closest<HTMLButtonElement>('button');
      if (!button || button.disabled) return;
      if (button.dataset.livery) {
        const id = button.dataset.livery as LiveryId;
        this.onLivery?.(id);
        // The panel re-renders: keep the keyboard on the swatch just picked.
        this.career.querySelector<HTMLButtonElement>(`[data-livery="${id}"]`)?.focus();
      }
      else if (button.id === 'career-lap') this.onLap?.();
    });
    for (const item of this.list.querySelectorAll<HTMLButtonElement>('[data-open]')) {
      item.addEventListener('click', () => this.openPanel(item));
    }
    this.back.addEventListener('click', () => this.closePanel());
    this.renderPriceLists();
    this.button.addEventListener('click', () => this.toggle());
    // Capture phase: runs before the full map's own Esc handler can close it and free the key,
    // and keeps menu keys (arrows, Space, Enter, WASD) away from the car's input while paused.
    addEventListener('keydown', (e) => {
      if (e.code === 'Escape') {
        if (e.repeat || this.blocked()) return;
        e.preventDefault();
        if (this.open && this.list.hidden) this.closePanel();
        else this.toggle();
        return;
      }
      if (!this.open) return;
      if (e.code === 'ArrowDown' || e.code === 'ArrowUp') {
        e.preventDefault();
        this.step(e.code === 'ArrowDown' ? 1 : -1);
      }
      if (/^(Arrow|Space|Enter|Key[WASDRE])/.test(e.code)) e.stopPropagation();
    }, { capture: true });
  }

  get open(): boolean {
    return !this.root.hidden;
  }

  toggle() {
    if (this.open) this.close();
    else {
      this.root.hidden = false;
      this.showList();
      this.button.setAttribute('aria-expanded', 'true');
      this.root.querySelector<HTMLButtonElement>('#resume')!.focus();
    }
  }

  close() {
    this.root.hidden = true;
    this.button.setAttribute('aria-expanded', 'false');
    this.button.blur();
  }

  private showList() {
    this.list.hidden = false;
    for (const panel of this.panels) panel.hidden = true;
    this.back.hidden = true;
    this.title.textContent = 'Paused';
    this.root.classList.remove('wide');
  }

  private openPanel(item: HTMLButtonElement) {
    const panel = this.panels.find((p) => p.dataset.panel === item.dataset.open);
    if (!panel) return;
    this.from = item;
    this.list.hidden = true;
    panel.hidden = false;
    this.back.hidden = false;
    this.title.textContent = panel.dataset.title ?? '';
    this.root.classList.toggle('wide', panel.dataset.panel !== 'settings');
    this.onPanel?.(panel.dataset.panel ?? '');
    (panel.querySelector<HTMLElement>('select, input, a, .challenge-row, [data-autofocus]:not(:disabled)') ?? this.back).focus();
  }

  private closePanel() {
    this.showList();
    (this.from ?? this.root.querySelector<HTMLButtonElement>('#resume')!).focus();
  }

  /** Arrow keys: move focus to the next/previous visible item (list) or control (panel). */
  private step(dir: 1 | -1) {
    const scope = this.list.hidden ? this.root : this.list;
    const items = [...scope.querySelectorAll<HTMLElement>('button, select, input, a')]
      .filter((el) => el.offsetParent !== null);
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[(i + dir + items.length) % items.length].focus();
  }

  private set(patch: Partial<Settings>) {
    Object.assign(this.settings, patch);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(this.settings));
    this.onChange?.(this.settings);
  }

  /** What pays and what it costs, written out from the same tables the game prices with. */
  private renderPriceLists() {
    const row = (name: string, what: string, amount: string) => `<tr><td><b>${name}</b><span>${what}</span></td><td>${amount}</td></tr>`;
    const price = (r: BountyRule) => `$${r.rate.toFixed(r.rate < 0.1 ? 3 : 2)}${r.unit ?? (r.continuous ? '/s' : '')}`;
    const pays = Object.values(BOUNTIES).map((r) => row(r.label, r.what, price(r)) + (r === BOUNTIES.graze
      ? row(`${r.label} · person`, 'Within a meter of a cyclist, scooter or someone crossing who would have been missed, with the taxi on the road (a sidewalk or plaza pass pays nothing). If they have to jump, SeaTaxi sells that clip too; you get nothing for it.', price(r))
      : '')).join('');
    this.root.querySelector('#rules')!.innerHTML =
      `<p>SeaTaxi buys every risky clip as training data, at the rate below × your speed² (quoted at 45 mph; nothing under 18 mph). ` +
      `Sell the next within ${STREAK_WINDOW} s for ×2 … ×${MAX_MULTIPLIER}; touching another car ends the streak. A rider aboard tips ${TIP_SHARE * 100}% of every clip on top, paid only if you get them there in time. The money feed lists every dollar as it lands: ` +
      `green in, red out, amber is SeaTaxi's cut, struck through is a clip that was voided.</p><table class="menu-table">${pays}</table>`;
    const c = DRIVER_COSTS;
    const costs = [
      row('Crash damage', 'The autopilot always disengages first, so every crash is yours.', `$${c.DAMAGE_PER_IMPACT} per m/s`),
      row('Licence strike', 'Someone jumps clear of a taxi that would have hit them in a crosswalk or on a sidewalk or plaza (a rider in the roadway, or someone stepping off the kerb or out mid-block into your path, is not on you). ' +
        `Ends your streak, costs the ride a star; a sidewalk strike also voids the sidewalk clip and any shortcut under way. The first strike each shift is a warning; ` +
        `from strike ${c.RETRAINING_STRIKE} (the third fine) on, dispatch pauses ${c.RETRAINING_SECONDS} s for a mandatory retraining module. Strikes reset every shift.`,
        c.STRIKE_FINES.map((f) => (f ? `$${f}` : 'warning')).join(' → ')),
      row('Vehicle lease', 'Billed per hour on the shift clock.', `$${c.LEASE_PER_HOUR}/h`),
      row('Insurance', 'Commercial rideshare policy.', `$${c.INSURANCE_PER_HOUR.toFixed(2)}/h`),
      row('Charging', 'Per km driven, plus every second of boost.', `$${c.CHARGING_PER_KM.toFixed(2)}/km`),
    ].join('');
    this.root.querySelector('#costs')!.innerHTML =
      `<p>Fines come out of your cut on the spot. The rest is billed on your shift statement.</p><table class="menu-table">${costs}</table>`;
  }

  /** Fill the daily panel's card. */
  renderDaily(card: DailyCard) {
    const set = (id: string, text: string) => { this.root.querySelector(`#${id}`)!.textContent = text; };
    set('daily-date', card.date);
    set('daily-theme', card.theme);
    set('daily-start', card.start);
    set('daily-slot', card.slot);
    set('daily-weather', card.weather);
    this.dailyPlay.disabled = card.blocked !== null;
    this.dailyPlay.querySelector('small')!.textContent = card.blocked ?? 'same riders for everyone';
  }

  /** The career panel: title, progress, the ladder, liveries and the file's lifetime totals. */
  renderCareer(file: DriverFile, autonomy: number, lapReady: boolean) {
    const tier = tierAt(file.points);
    const here = CAREER_TIERS[tier];
    const next = CAREER_TIERS[tier + 1];
    const n = (v: number) => Math.floor(v).toLocaleString('en-US');
    const dollars = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    this.careerItem.textContent = here.name;
    const fill = next ? (file.points - here.at) / (next.at - here.at) : 1;
    const ladder = CAREER_TIERS.map((t, i) => {
      const unlocks = UNLOCK_LIST.filter((u) => u.tier === i).map((u) => `${u.name}${u.perk ? ' (free shifts)' : ''}`).join(' · ');
      return `<tr class="${i <= tier ? 'reached' : ''}"><td><b>${t.name}</b><span>${unlocks || 'A provisional title'}</span></td><td>${n(t.at)}</td></tr>`;
    }).join('');
    const liveries = (Object.keys(LIVERIES) as LiveryId[]).map((id) => {
      const l = LIVERIES[id];
      const open = liveryUnlocked(file.points, id);
      const at = l.unlock ? CAREER_TIERS[UNLOCK_LIST.find((u) => u.id === l.unlock)!.tier].name : '';
      return `<button type="button" class="career-livery" data-livery="${id}" aria-pressed="${file.livery === id}" ${open ? '' : 'disabled'} style="--body: ${l.body}; --stripe: ${l.stripe}">` +
        `<i></i>${l.name}<small>${open ? (file.livery === id ? 'on the car' : 'paint it') : at}</small></button>`;
    }).join('');
    const facts: [string, string][] = [
      ['Shifts', n(file.shifts)], ['Rides', n(file.rides)], ['Take-home', dollars(file.takeHome)],
      ['Training data', dollars(file.trainingData)], ['Incidents', n(file.incidents)], ['Crashes', n(file.crashes)],
      ['Clean shifts', n(file.cleanShifts)], ['Best streak', file.bestStreak > 1 ? `×${file.bestStreak}` : '—'],
    ];
    this.career.innerHTML =
      `<p class="career-tier"><small>Your title</small>${here.name}</p>` +
      `<div class="career-bar"><i style="width: ${(fill * 100).toFixed(1)}%"></i></div>` +
      `<p class="career-next">${next ? `${n(file.points)} / ${n(next.at)} contribution to <b>${next.name}</b>` : `${n(file.points)} contribution · top of the ladder`}</p>` +
      `<p class="career-how">Contribution is your take-home plus the training data you sell, with ${Math.round(CLEAN_BONUS * 100)}% on top for a clean shift (rides, no crash, no licence strike). A losing shift adds nothing. ` +
      `Fleet autonomy: <b>${autonomy.toFixed(2)}%</b>. Every promotion moves it; the last one finishes it.</p>` +
      (lapReady ? '<button id="career-lap" class="menu-item" type="button">Watch your replacement drive <small>one lap of the block</small></button>' : '') +
      `<h3 class="daily-board-head">The ladder</h3><table class="menu-table career-ladder">${ladder}</table>` +
      `<h3 class="daily-board-head">Livery</h3><div class="career-liveries">${liveries}</div>` +
      `<h3 class="daily-board-head">On file</h3><dl class="daily-facts">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>` +
      `<p class="career-how">Fair play: today's shift, its board and the challenges run the standard loadout, with no priority dispatch and no pre-charged Override. ` +
      `Liveries, the horn and the partner channel are cosmetic and come along everywhere.</p>` +
      '<p class="career-how">The file lives on this device only. Clearing site data ends your career, like most careers.</p>';
  }

  /** Today's top 20, or why there isn't one. */
  renderBoard(board: DailyBoard) {
    this.dailyBoard.replaceChildren();
    if (board.state !== 'ready') {
      this.dailyStatus.textContent = board.state === 'loading' ? 'Fetching the board…' : board.message;
      return;
    }
    this.dailyStatus.textContent = board.entries.length ? '' : 'Nobody has filed today. The top spot is a one-ride shift away.';
    this.dailyBoard.replaceChildren(...board.entries.map((e) => {
      const li = document.createElement('li');
      if (board.me && e.handle === board.me) li.className = 'me';
      const rank = document.createElement('b');
      rank.textContent = String(e.rank);
      const who = document.createElement('span');
      who.textContent = e.handle;
      const score = document.createElement('i');
      score.textContent = `${e.score < 0 ? '-' : ''}$${Math.abs(e.score).toFixed(2)}`;
      li.append(rank, who, score);
      return li;
    }));
  }
}
