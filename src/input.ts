export interface DriveInput {
  /** 0..1 */
  throttle: number;
  /** 0..1; brakes while rolling forward, reverses when stopped */
  brake: number;
  /** -1 (left) .. 1 (right) */
  steer: number;
  handbrake: boolean;
  /** true for exactly one read per press */
  reset: boolean;
}

const DEADZONE = 0.15;

export class Input {
  private readonly keys = new Set<string>();
  private resetHeld = false;

  constructor(target: Window) {
    target.addEventListener('keydown', (e) => {
      // Enter activates focused HUD buttons; Space always belongs to the handbrake.
      if (e.target instanceof HTMLElement && (e.target.closest('input, select, textarea') || e.target.isContentEditable ||
          (e.target.closest('button') && e.code === 'Enter'))) return;
      if (/^(Key[WASDR]|Arrow|Space)/.test(e.code) && e.target instanceof HTMLButtonElement) e.target.blur();
      this.keys.add(e.code);
      if (e.code === 'Space' || e.code.startsWith('Arrow')) e.preventDefault();
    });
    target.addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
      if (e.code === 'Space') e.preventDefault();
    });
    target.addEventListener('blur', () => this.keys.clear());
  }

  read(): DriveInput {
    const k = (...codes: string[]) => (codes.some((c) => this.keys.has(c)) ? 1 : 0);
    let throttle = k('KeyW', 'ArrowUp');
    let brake = k('KeyS', 'ArrowDown');
    let steer = k('KeyD', 'ArrowRight') - k('KeyA', 'ArrowLeft');
    let handbrake = this.keys.has('Space');
    let resetDown = this.keys.has('KeyR');

    const pad = navigator.getGamepads?.().find((p) => p !== null);
    if (pad) {
      const stick = pad.axes[0] ?? 0;
      if (Math.abs(stick) > DEADZONE) steer = Math.sign(stick) * (Math.abs(stick) - DEADZONE) / (1 - DEADZONE);
      throttle = Math.max(throttle, pad.buttons[7]?.value ?? 0);
      brake = Math.max(brake, pad.buttons[6]?.value ?? 0);
      handbrake ||= pad.buttons[0]?.pressed ?? false;
      resetDown ||= pad.buttons[3]?.pressed ?? false;
    }

    const reset = resetDown && !this.resetHeld;
    this.resetHeld = resetDown;
    return { throttle, brake, steer, handbrake, reset };
  }
}
