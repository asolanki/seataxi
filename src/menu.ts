import { DRIVER_COSTS } from './lore';
import { BOUNTIES, MAX_MULTIPLIER, STREAK_WINDOW } from './stunts';

/**
 * Pause menu: resume, graphics quality, volume, how bounties work, controls and credits. Esc
 * (or the Menu button) toggles it; the game is paused while it's open. Settings persist in
 * localStorage.
 */

export type Quality = 'auto' | 'high' | 'balanced' | 'low';

export interface Settings {
  quality: Quality;
  /** 0..1 */
  volume: number;
}

const STORAGE_KEY = 'seataxi.settings';
const DEFAULTS: Settings = { quality: 'auto', volume: 0.8 };

const QUALITY_LABELS: Record<Quality, string> = {
  auto: 'Auto (holds 120 fps)',
  high: 'High',
  balanced: 'Balanced',
  low: 'Low',
};

function load(): Settings {
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<Settings>;
    return {
      quality: s.quality && s.quality in QUALITY_LABELS ? s.quality : DEFAULTS.quality,
      volume: typeof s.volume === 'number' ? Math.min(1, Math.max(0, s.volume)) : DEFAULTS.volume,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export class Menu {
  readonly settings = load();
  onChange?: (settings: Settings) => void;
  private readonly root = document.getElementById('menu')!;
  private readonly button = document.getElementById('menu-toggle') as HTMLButtonElement;

  /** `blocked()` is true while something else owns Esc (the full map). */
  constructor(private readonly blocked: () => boolean) {
    const quality = this.root.querySelector<HTMLSelectElement>('#quality')!;
    for (const [value, label] of Object.entries(QUALITY_LABELS)) quality.add(new Option(label, value));
    quality.value = this.settings.quality;
    quality.addEventListener('change', () => this.set({ quality: quality.value as Quality }));

    const volume = this.root.querySelector<HTMLInputElement>('#volume')!;
    volume.value = String(Math.round(this.settings.volume * 100));
    volume.addEventListener('input', () => this.set({ volume: Number(volume.value) / 100 }));

    this.root.querySelector('#resume')!.addEventListener('click', () => this.close());
    this.renderRules();
    this.button.addEventListener('click', () => this.toggle());
    // Capture phase: runs before the full map's own Esc handler can close it and free the key.
    addEventListener('keydown', (e) => {
      if (e.code !== 'Escape' || e.repeat || this.blocked()) return;
      e.preventDefault();
      this.toggle();
    }, { capture: true });
  }

  get open(): boolean {
    return !this.root.hidden;
  }

  toggle() {
    if (this.open) this.close();
    else {
      this.root.hidden = false;
      this.button.setAttribute('aria-expanded', 'true');
      this.root.querySelector<HTMLButtonElement>('#resume')!.focus();
    }
  }

  close() {
    this.root.hidden = true;
    this.button.setAttribute('aria-expanded', 'false');
    this.button.blur();
  }

  private set(patch: Partial<Settings>) {
    Object.assign(this.settings, patch);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(this.settings));
    this.onChange?.(this.settings);
  }

  /** The bounty rules, written out from the same table the tracker prices with. */
  private renderRules() {
    const rules = this.root.querySelector('#rules')!;
    const rows = Object.values(BOUNTIES).map((r) =>
      `<tr><th>${r.label}</th><td>${r.what}</td><td>$${r.rate.toFixed(2)}${r.continuous ? '/s' : ''}</td></tr>`).join('');
    const c = DRIVER_COSTS;
    rules.innerHTML =
      `<p>SeaTaxi buys every risky clip as training data. Each pays its rate at 45 mph × your speed², so half the speed pays a quarter and nothing under 18 mph counts. ` +
      `Ongoing ones pay when they end. Sell the next within ${STREAK_WINDOW} s for ×2, ×3 … ×${MAX_MULTIPLIER}; ` +
      `the clock holds while one is building. A crash or someone jumping out of your way ends the streak.</p>` +
      `<table>${rows}</table>` +
      `<p class="costs">What it costs you: a crash is $${c.DAMAGE_PER_IMPACT} of damage per m/s of impact (the autopilot always disengages first, so it's yours). ` +
      `Anyone who has to jump out of your way is an incident report and a $${c.INCIDENT_DEDUCTIBLE} deductible, on the spot. A rattled rider leaves a $${c.CLEANING_FEE} cleaning fee. ` +
      `Lease ($${c.LEASE_PER_HOUR}/h), insurance ($${c.INSURANCE_PER_HOUR}/h) and charging come out at the end of the shift.</p>`;
  }
}
