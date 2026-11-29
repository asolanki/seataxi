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

/** What the touch controls and the HUD show about the car; set once a frame (see Input.setCues). */
export interface TouchCues {
  /** The taxi is rolling backwards: the R cue on the stick and the gear chip. */
  reversing: boolean;
  /** Override meter, 0..1: fills the Boost button. */
  charge: number;
  /** The boost is firing this frame. */
  boosting: boolean;
}

const DEADZONE = 0.15;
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

/**
 * Finger travel (CSS px) from the stick's centre to full deflection; past it the stick follows the
 * thumb. Where a thumb may start the stick (the left 45% of the screen) is CSS: #stick-zone.
 */
const STICK_RADIUS = 56;
/** Share of the travel that still reads as centred, on each axis. */
const STICK_DEAD = 0.14;
/** Steer curve: >1 keeps small thumb movements fine while full lock is unchanged. */
const STICK_STEER_CURVE = 1.3;
/** The pedals reach full at this share of the travel, so a firm push never needs the rim. */
const STICK_PEDAL_REACH = 0.9;
/** Charge above which the Boost button reads as ready (Override's own minimum start). */
const BOOST_READY = 0.12;

/** The first-touch hint shows on this many launches, then stays out of the way. */
const HINT_KEY = 'seataxi.touchHint';
const HINT_LAUNCHES = 3;
const HINT_SECONDS = 7;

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
  el.addEventListener('contextmenu', (e) => e.preventDefault());
}

/** A dead zone with the rest of the travel rescaled to 0..1, then bent by `curve`. */
function shape(v: number, reach: number, curve: number): number {
  const m = (Math.abs(v) / reach - STICK_DEAD) / (1 - STICK_DEAD);
  return m > 0 ? Math.sign(v) * Math.min(1, m) ** curve : 0;
}

/**
 * The floating thumbstick. A thumb that lands anywhere in the left of the screen (outside the HUD
 * panels, which sit above the zone) puts the stick's centre under itself: push up for gas (analog),
 * pull down for the brake (and, once stopped, reverse), left/right to steer (analog). Dragging past
 * the rim pulls the stick along, so the thumb never runs out of travel.
 */
class Thumbstick {
  steer = 0;
  throttle = 0;
  brake = 0;
  private id = -1;
  private cx = 0;
  private cy = 0;
  private mode = '';
  private readonly knob: HTMLElement;

  constructor(zone: HTMLElement, private readonly stick: HTMLElement, private readonly root: HTMLElement, onTouch: () => void) {
    this.knob = stick.querySelector('.knob')!;
    zone.addEventListener('pointerdown', (e) => {
      onTouch();
      if (this.id !== -1 || e.pointerType === 'mouse') return;
      e.preventDefault();
      this.id = e.pointerId;
      zone.setPointerCapture(e.pointerId);
      this.cx = e.clientX;
      this.cy = e.clientY;
      root.classList.add('held');
      stick.classList.add('on');
      this.move(e.clientX, e.clientY);
    });
    zone.addEventListener('pointermove', (e) => {
      if (e.pointerId === this.id) this.move(e.clientX, e.clientY);
    });
    const end = (e: PointerEvent) => { if (e.pointerId === this.id) this.release(); };
    zone.addEventListener('pointerup', end);
    zone.addEventListener('pointercancel', end);
    zone.addEventListener('lostpointercapture', end);
    zone.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  get held(): boolean {
    return this.id !== -1;
  }

  release() {
    if (this.id === -1) return;
    this.id = -1;
    this.steer = this.throttle = this.brake = 0;
    this.setMode('');
    this.root.classList.remove('held');
    this.stick.classList.remove('on');
    this.knob.style.transform = '';
  }

  private move(x: number, y: number) {
    let dx = x - this.cx;
    let dy = y - this.cy;
    const d = Math.hypot(dx, dy);
    if (d > STICK_RADIUS) {
      // Past the rim the stick comes with the thumb.
      const pull = (d - STICK_RADIUS) / d;
      this.cx += dx * pull;
      this.cy += dy * pull;
      dx = x - this.cx;
      dy = y - this.cy;
    }
    this.stick.style.transform = `translate3d(${this.cx.toFixed(1)}px, ${this.cy.toFixed(1)}px, 0)`;
    this.knob.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`;
    const nx = dx / STICK_RADIUS;
    const ny = dy / STICK_RADIUS;
    this.steer = shape(nx, 1, STICK_STEER_CURVE);
    const pedal = shape(ny, STICK_PEDAL_REACH, 1);
    this.throttle = pedal < 0 ? -pedal : 0;
    this.brake = pedal > 0 ? pedal : 0;
    this.setMode(this.brake > 0 ? 'brake' : this.throttle > 0 ? 'gas' : '');
  }

  private setMode(mode: string) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.stick.dataset.mode = mode;
  }
}

export class Input {
  private readonly keys = new Set<string>();
  private resetHeld = false;
  /** The floating thumbstick, once the touch controls are mounted. */
  private thumb: Thumbstick | null = null;
  /** The keyboard's virtual stick, ramped so a key press is not a full-lock step. */
  private keySteer = 0;
  private lastBoost = false;
  private boostRumbleAt = 0;
  private pad: Gamepad | null = null;
  private boostButton: HTMLElement | null = null;
  private cues: TouchCues = { reversing: false, charge: -1, boosting: false };
  private hintTimer = 0;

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
    const letGo = () => {
      this.keys.clear();
      this.thumb?.release();
    };
    target.addEventListener('blur', letGo);
    document.addEventListener('visibilitychange', () => { if (document.hidden) letGo(); });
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
    const thumb = this.thumb?.held ? this.thumb : null;
    if (thumb) {
      throttle = Math.max(throttle, thumb.throttle);
      brake = Math.max(brake, thumb.brake);
      this.keySteer = thumb.steer;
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
   * Once a frame: what the touch controls and the HUD should show. The body's `reversing` class
   * lights the R cue on the stick and the gear chip; the Boost button fills with the meter.
   * Writes the DOM only when something changed.
   */
  setCues(next: TouchCues): void {
    const cues = this.cues;
    if (next.reversing !== cues.reversing) {
      cues.reversing = next.reversing;
      document.body.classList.toggle('reversing', next.reversing);
    }
    const button = this.boostButton;
    if (!button) return;
    const charge = Math.round(next.charge * 50) / 50;
    if (charge !== cues.charge) {
      cues.charge = charge;
      button.style.setProperty('--charge', charge.toFixed(2));
      button.classList.toggle('ready', charge > BOOST_READY);
    }
    if (next.boosting !== cues.boosting) {
      cues.boosting = next.boosting;
      button.classList.toggle('firing', next.boosting);
    }
  }

  /**
   * On-screen controls for phones and tablets. Left: a floating thumbstick (steer, gas, brake,
   * reverse). Right: big Boost and Drift buttons and a small Reset, which hold the matching
   * keyboard keys; a drag anywhere else on the right still orbits the camera. Every control keeps
   * its own pointer, so the stick, Drift and Boost work together with two thumbs.
   */
  private mountTouch() {
    const root = document.getElementById('touch');
    const zone = document.getElementById('stick-zone');
    const stick = document.getElementById('stick');
    if (!root || !zone || !stick || !root.hidden) return;
    root.hidden = false;
    zone.hidden = false;
    document.body.classList.add('touch');
    const hint = document.getElementById('touch-hint')!;
    const thumb = new Thumbstick(zone, stick, root, () => this.showHint(hint));
    this.thumb = thumb;
    // A mouse on a touch laptop must reach the camera drag under the zone, so the zone only
    // listens while the last pointer was a finger or a pen.
    addEventListener('pointerdown', (e) => { zone.style.pointerEvents = e.pointerType === 'mouse' ? 'none' : ''; }, { capture: true, passive: true });
    // Pinch and double-tap zoom belong to the page on iOS even with touch-action set on some versions.
    for (const gesture of ['gesturestart', 'gesturechange']) document.addEventListener(gesture, (e) => e.preventDefault());
    for (const button of root.querySelectorAll<HTMLButtonElement>('button[data-code]')) {
      const code = button.dataset.code!;
      bindHold(button, () => {
        this.keys.add(code);
        navigator.vibrate?.(8); // Android only; iOS has no haptics API
      }, () => this.keys.delete(code));
    }
    this.boostButton = document.getElementById('btn-boost');
  }

  /** One line on the first touches: where the thumbs go. Shown on the first few launches only. */
  private showHint(hint: HTMLElement) {
    if (this.hintTimer) return;
    let launches = 0;
    try { launches = Number(localStorage.getItem(HINT_KEY)) || 0; } catch { /* private window */ }
    if (launches >= HINT_LAUNCHES) { this.hintTimer = -1; return; }
    try { localStorage.setItem(HINT_KEY, String(launches + 1)); } catch { /* private window */ }
    hint.hidden = false;
    this.hintTimer = window.setTimeout(() => { hint.hidden = true; }, HINT_SECONDS * 1000);
  }
}
