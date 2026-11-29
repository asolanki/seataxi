/**
 * The taxi meter, bottom right (Crazy Taxi's fare meter, as a red 7-segment cab meter): time
 * left, the running fare with an LED progress bar while a rider is aboard, your cut in big digits
 * that roll up, and what SeaTaxi kept.
 *
 * Every gain flies in: a "+$4.20" chip leaves its line in the money feed (or the printed receipt,
 * for fares) and lands in your cut, which flares white. A fine snaps the cut down with a red
 * flicker. When SeaTaxi takes its share, its line flickers.
 */

/** Seconds for the shown numbers to close most of the gap to the real ones. */
const ROLL_TIME = 0.35;
/** Gains smaller than this don't get a flying chip (rounding, comfort tips settling). */
const CHIP_MIN = 0.05;
const CHIP_FLIGHT_MS = 650;
const SEGMENTS = 12;

export interface WalletState {
  /** Shift active (time and fare rows only show during a shift). */
  active: boolean;
  timeLeft: number;
  earnings: number;
  kept: number;
  /** Current fare on the meter, or null with nobody aboard. */
  fare: number | null;
  /** 0..1 of the ride driven. */
  progress: number;
}

const money = (v: number) => v.toFixed(2);

export class Wallet {
  private readonly root = document.getElementById('wallet')!;
  private readonly time = document.getElementById('wallet-time')!;
  private readonly timeValue = document.getElementById('wallet-time-value')!;
  private readonly fareRow = document.getElementById('wallet-fare')!;
  private readonly fareValue = document.getElementById('wallet-fare-value')!;
  private readonly segments: HTMLElement[] = [];
  private readonly cut = document.getElementById('wallet-cut-value')!;
  private readonly kept = document.getElementById('wallet-kept')!;
  private readonly keptValue = document.getElementById('wallet-kept-value')!;
  private shownCut = 0;
  private shownKept = 0;
  private lastEarnings = 0;
  private lastKept = 0;
  private lastSecond = -1;

  constructor() {
    const bar = document.getElementById('wallet-fare-bar')!;
    for (let i = 0; i < SEGMENTS; i++) this.segments.push(bar.appendChild(document.createElement('i')));
  }

  /**
   * `from` is where a gain's chip starts (an element on screen); defaults to the money feed.
   */
  update(dt: number, s: WalletState, from?: Element | null) {
    // New money: chips fly in, the cut pulses. A drop (a fine, or a new shift) snaps straight down.
    const gained = s.earnings - this.lastEarnings;
    if (gained >= CHIP_MIN) this.fly(gained, from ?? document.getElementById('ledger'));
    if (gained < 0) {
      this.shownCut = s.earnings;
      if (s.earnings !== 0) this.flash(this.root, 'loss'); // a fine, not a new shift
    }
    this.lastEarnings = s.earnings;
    if (s.kept - this.lastKept >= CHIP_MIN) this.flash(this.kept);
    if (s.kept < this.lastKept) this.shownKept = s.kept;
    this.lastKept = s.kept;

    const k = 1 - Math.exp(-dt / (ROLL_TIME / 3));
    this.shownCut = Math.abs(s.earnings - this.shownCut) < 0.005 ? s.earnings : this.shownCut + (s.earnings - this.shownCut) * k;
    this.shownKept = Math.abs(s.kept - this.shownKept) < 0.005 ? s.kept : this.shownKept + (s.kept - this.shownKept) * k;
    this.cut.textContent = money(this.shownCut);
    this.keptValue.textContent = `$${money(this.shownKept)}`;

    this.time.hidden = !s.active;
    const second = Math.ceil(s.timeLeft);
    if (second !== this.lastSecond) {
      this.lastSecond = second;
      this.timeValue.textContent = `${Math.floor(second / 60)}:${String(second % 60).padStart(2, '0')}`;
      this.time.classList.toggle('low', s.active && second <= 20);
    }
    this.fareRow.hidden = s.fare === null;
    if (s.fare !== null) {
      this.fareValue.textContent = money(s.fare); // 7-segment digits: the "FARE" label carries the unit
      const lit = Math.round(Math.min(1, Math.max(0, s.progress)) * SEGMENTS);
      this.segments.forEach((seg, i) => seg.classList.toggle('on', i < lit));
    }
  }

  private fly(amount: number, from: Element | null) {
    const chip = document.createElement('div');
    chip.className = 'wallet-chip';
    chip.textContent = `+$${money(amount)}`;
    document.body.append(chip);
    const a = (from ?? this.root).getBoundingClientRect();
    const b = this.cut.getBoundingClientRect();
    const x0 = a.left + a.width / 2, y0 = a.top + Math.min(a.height, 40) / 2;
    const x1 = b.left + b.width / 2, y1 = b.top + b.height / 2;
    chip.style.left = `${x0}px`;
    chip.style.top = `${y0}px`;
    // An arc: up first, then down into the meter.
    const flight = chip.animate([
      { transform: 'translate(-50%, -50%) scale(1)', opacity: 0 },
      { transform: `translate(calc(-50% + ${(x1 - x0) * 0.35}px), calc(-50% + ${(y1 - y0) * 0.1 - 40}px)) scale(1.25)`, opacity: 1, offset: 0.35 },
      { transform: `translate(calc(-50% + ${x1 - x0}px), calc(-50% + ${y1 - y0}px)) scale(0.6)`, opacity: 0.9 },
    ], { duration: CHIP_FLIGHT_MS, easing: 'cubic-bezier(.3,.1,.4,1)' });
    flight.onfinish = () => {
      chip.remove();
      this.flash(this.root, 'gain');
    };
  }

  private flash(el: Element, cls = 'flash') {
    el.classList.remove(cls);
    void (el as HTMLElement).offsetWidth; // restart the animation
    el.classList.add(cls);
  }
}
