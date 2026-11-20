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
/**
 * Keyboard steering is a pair of switches, so ramp them into a virtual stick. Rising at 20/s
 * reaches full lock in 50 ms (three frames) — quick enough to feel connected, soft enough that
 * a tap is partial lock rather than a digital snap. Releasing at 26/s is near-instant so
 * countersteer flicks still bite.
 */
const KEY_STEER_RISE = 20;
const KEY_STEER_FALL = 26;
/** Stick curve: >1 leaves more precision around centre while full lock is unchanged. */
const PAD_STEER_CURVE = 1.45;
/** Trigger curve: a little more pedal travel near the top for fine throttle on exits. */
const PAD_TRIGGER_CURVE = 1.2;
/** Boost rumble re-fires this often while held (ms), so the pad keeps buzzing without spam. */
const BOOST_RUMBLE_EVERY = 180;

/** Chrome's haptics call is not in every TypeScript lib yet; the shape is stable. */
interface RumbleActuator {
  playEffect?: (type: 'dual-rumble', params: { startDelay: number; duration: number; strongMagnitude: number; weakMagnitude: number }) => Promise<unknown>;
}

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
  /** The keyboard's virtual stick, ramped so a key press is not a full-lock step. */
  private keySteer = 0;
  private lastBoost = false;
  private boostRumbleAt = 0;
  private pad: Gamepad | null = null;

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

  /** `dt` is one physics step: the keyboard ramp is time-based, not per-read. */
  read(dt = 1 / 60): DriveInput {
    const k = (...codes: string[]) => (codes.some((c) => this.keys.has(c)) ? 1 : 0);
    let throttle = k('KeyW', 'ArrowUp');
    let brake = k('KeyS', 'ArrowDown');
    let handbrake = this.keys.has('Space');
    let boost = this.keys.has('KeyE');
    let resetDown = this.keys.has('KeyR');

    const pad = navigator.getGamepads?.().find((p) => p !== null && p.connected) ?? null;
    this.pad = pad;
    let stick = 0;
    if (pad) {
      const raw = pad.axes[0] ?? 0;
      if (Math.abs(raw) > DEADZONE) {
        const mag = (Math.abs(raw) - DEADZONE) / (1 - DEADZONE);
        stick = Math.sign(raw) * mag ** PAD_STEER_CURVE;
      }
      const trigger = (v: number) => (v > 0.02 ? v ** PAD_TRIGGER_CURVE : 0);
      throttle = Math.max(throttle, trigger(pad.buttons[7]?.value ?? 0));
      brake = Math.max(brake, trigger(pad.buttons[6]?.value ?? 0));
      handbrake ||= pad.buttons[0]?.pressed ?? false;
      boost ||= pad.buttons[1]?.pressed ?? false;
      resetDown ||= pad.buttons[3]?.pressed ?? false;
    }

    // Touch and pad are already analog: take them straight. The keyboard drives a virtual
    // stick that bites in fast and unwinds faster, so taps are partial lock, not a snap.
    const keysSteer = k('KeyD', 'ArrowRight') - k('KeyA', 'ArrowLeft');
    if (this.touchSteer !== null) {
      this.keySteer = this.touchSteer;
    } else if (stick !== 0) {
      this.keySteer = stick;
    } else {
      const step = (Math.abs(keysSteer) < Math.abs(this.keySteer) || keysSteer * this.keySteer < 0 ? KEY_STEER_FALL : KEY_STEER_RISE) * dt;
      this.keySteer = this.keySteer < keysSteer
        ? Math.min(keysSteer, this.keySteer + step)
        : Math.max(keysSteer, this.keySteer - step);
    }

    const now = performance.now();
    if (boost && !this.lastBoost) {
      this.rumble(0.45, 260);
      this.boostRumbleAt = now + BOOST_RUMBLE_EVERY;
    } else if (boost && now >= this.boostRumbleAt) {
      this.rumble(0.22, 130);
      this.boostRumbleAt = now + BOOST_RUMBLE_EVERY;
    } else if (!boost) {
      this.boostRumbleAt = 0;
    }
    this.lastBoost = boost;

    const reset = resetDown && !this.resetHeld;
    this.resetHeld = resetDown;
    return { throttle, brake, steer: this.keySteer, handbrake, boost, reset };
  }

  /** Gamepad haptics on impacts, landings and the Override shove (no-op without a pad). */
  rumble(strength: number, ms = 150): void {
    const actuator = (this.pad as (Gamepad & { vibrationActuator?: RumbleActuator }) | null)?.vibrationActuator;
    if (!actuator?.playEffect) return;
    const s = Math.max(0, Math.min(1, strength));
    try {
      void actuator.playEffect('dual-rumble', {
        startDelay: 0,
        duration: ms,
        strongMagnitude: s,
        weakMagnitude: Math.min(1, s * 0.5),
      }).catch(() => {});
    } catch {
      // A pad that drops out mid-effect must not take the frame down with it.
    }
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
