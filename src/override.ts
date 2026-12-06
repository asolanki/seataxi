/**
 * Boost: the safety limiter, switched off by you. Every clip you sell charges the meter; holding
 * boost (E, gamepad B, touch Boost) drains it for a shove past the motor's power limit. Clips buy
 * speed, speed buys clips: the core loop feeding itself.
 */

/**
 * Charge per clip sold. Fixed, not per dollar: bounties scale with speed², so a dollar charge
 * refilled the meter from a single 120 mph near miss and the boost never ran out.
 */
const CHARGE_PER_CLIP = 0.15;
/** Seconds of boost in a full meter. */
const BOOST_SECONDS = 4;
/** A fresh boost needs at least this much charge, so a near-empty meter doesn't stutter. */
const MIN_START = 0.12;
/** Charge at the start of each shift: enough to find out the button exists. */
const SHIFT_START_CHARGE = 0.5;

export class Override {
  charge = 0;
  active = false;
  private readonly root: HTMLElement;
  private readonly bar: HTMLElement;
  private shown = -1;

  constructor() {
    this.root = document.getElementById('override')!;
    this.bar = this.root.querySelector('i')!;
  }

  /** A new shift: half a meter, or a full one with the career's Override pre-charge (free shifts only). */
  reset(full = false) {
    this.charge = full ? 1 : SHIFT_START_CHARGE;
    this.active = false;
  }

  /** A clip was sold: charge the meter (a route optimization counts as `clips` of them). */
  feed(clips = 1) {
    this.charge = Math.min(1, this.charge + CHARGE_PER_CLIP * clips);
    this.root.classList.remove('charged');
    void this.root.offsetWidth; // restart the pulse
    this.root.classList.add('charged');
  }

  /** Whether the boost actually fires this physics step, draining the meter if so. */
  gate(wanted: boolean, dt: number): boolean {
    this.active = wanted && this.charge > (this.active ? 0 : MIN_START);
    if (this.active) this.charge = Math.max(0, this.charge - dt / BOOST_SECONDS);
    return this.active;
  }

  /** Per frame: bar width and the lit state. */
  updateHud() {
    const c = Math.round(this.charge * 200) / 200;
    if (c !== this.shown) {
      this.shown = c;
      this.bar.style.width = `${(1 - c) * 100}%`; // the cover over the uncharged share of the stripes
      this.root.classList.toggle('ready', c > MIN_START);
    }
    this.root.classList.toggle('on', this.active);
  }
}
