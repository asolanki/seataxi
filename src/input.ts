export interface DriveInput {
  /** 0..1 */
  throttle: number;
  /** 0..1; brakes while rolling forward, reverses when stopped */
  brake: number;
  /** -1 (left) .. 1 (right) */
  steer: number;
  handbrake: boolean;
  /** Override boost held (E, gamepad B, touch Boost). The game gates it on the Override meter. */
  boost: boolean;
  /** true for exactly one read per press */
  reset: boolean;
}

const DEADZONE = 0.15;
/** Fraction of the steering pad's half-width that still counts as straight ahead. */
const TOUCH_DEADZONE = 0.08;

/** Holds `el` pressed for one pointer at a time; `up` runs however the press ends. */
function bindHold(el: HTMLElement, down: (e: PointerEvent) => void, up: () => void) {
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    el.classList.add('on');
    down(e);
  });
  const release = () => { el.classList.remove('on'); up(); };
  el.addEventListener('pointerup', release);
  el.addEventListener('pointercancel', release);
  el.addEventListener('lostpointercapture', release);
}

export class Input {
  private readonly keys = new Set<string>();
  private resetHeld = false;
  /** Analog steer from the touch pad, or null when no finger is on it. */
  private touchSteer: number | null = null;

  constructor(target: Window) {
    target.addEventListener('keydown', (e) => {
      // Enter activates focused HUD buttons; Space always belongs to the handbrake.
      if (e.target instanceof HTMLElement && (e.target.closest('input, select, textarea') || e.target.isContentEditable ||
          (e.target.closest('button') && e.code === 'Enter'))) return;
      if (/^(Key[WASDRE]|Arrow|Space)/.test(e.code) && e.target instanceof HTMLButtonElement) e.target.blur();
      this.keys.add(e.code);
      if (e.code === 'Space' || e.code.startsWith('Arrow')) e.preventDefault();
    });
    target.addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
      if (e.code === 'Space') e.preventDefault();
    });
    target.addEventListener('blur', () => this.keys.clear());
    if (matchMedia('(pointer: coarse)').matches) this.mountTouch();
    else target.addEventListener('pointerdown', (e) => { if (e.pointerType === 'touch') this.mountTouch(); });
  }

  read(): DriveInput {
    const k = (...codes: string[]) => (codes.some((c) => this.keys.has(c)) ? 1 : 0);
    let throttle = k('KeyW', 'ArrowUp');
    let brake = k('KeyS', 'ArrowDown');
    let steer = this.touchSteer ?? k('KeyD', 'ArrowRight') - k('KeyA', 'ArrowLeft');
    let handbrake = this.keys.has('Space');
    let boost = this.keys.has('KeyE');
    let resetDown = this.keys.has('KeyR');

    const pad = navigator.getGamepads?.().find((p) => p !== null);
    if (pad) {
      const stick = pad.axes[0] ?? 0;
      if (Math.abs(stick) > DEADZONE) steer = Math.sign(stick) * (Math.abs(stick) - DEADZONE) / (1 - DEADZONE);
      throttle = Math.max(throttle, pad.buttons[7]?.value ?? 0);
      brake = Math.max(brake, pad.buttons[6]?.value ?? 0);
      handbrake ||= pad.buttons[0]?.pressed ?? false;
      boost ||= pad.buttons[1]?.pressed ?? false;
      resetDown ||= pad.buttons[3]?.pressed ?? false;
    }

    const reset = resetDown && !this.resetHeld;
    this.resetHeld = resetDown;
    return { throttle, brake, steer, handbrake, boost, reset };
  }

  /**
   * On-screen controls for phones and tablets: a steering pad (drag left/right, analog) and
   * Drift / Brake / Go / Reset buttons that hold the matching keyboard keys. Each control keeps
   * its own pointer, so steering and the pedals work with two thumbs at once.
   */
  private mountTouch() {
    const root = document.getElementById('touch');
    if (!root || !root.hidden) return;
    root.hidden = false;
    document.body.classList.add('touch');
    const pad = document.getElementById('touch-steer')!;
    const knob = pad.querySelector('i')!;
    const steerAt = (e: PointerEvent) => {
      const r = pad.getBoundingClientRect();
      const u = Math.max(-1, Math.min(1, ((e.clientX - r.left) / r.width) * 2 - 1));
      this.touchSteer = Math.abs(u) < TOUCH_DEADZONE ? 0 : u;
      knob.style.transform = `translateX(${(u * r.width) / 2}px)`;
    };
    bindHold(pad, steerAt, () => { this.touchSteer = null; knob.style.transform = ''; });
    pad.addEventListener('pointermove', (e) => { if (pad.hasPointerCapture(e.pointerId)) steerAt(e); });
    for (const button of root.querySelectorAll<HTMLButtonElement>('button[data-code]')) {
      const code = button.dataset.code!;
      bindHold(button, () => this.keys.add(code), () => this.keys.delete(code));
    }
  }
}
