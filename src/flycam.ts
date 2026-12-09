import * as THREE from 'three';

/**
 * Debug fly camera: detach from the taxi and fly the map at any speed. F toggles it (outside the
 * full map and the menu). WASD moves along the view, E / Space rise, Q / C sink, Shift is fast,
 * Alt is slow, the mouse wheel sets the cruise speed, drag (or the arrow keys) looks around, and T
 * drops the taxi on the nearest street below and flies back into it. The taxi is parked and the
 * shift clock stopped while flying; the city keeps streaming around the camera.
 */

/** Cruise speed when fly mode starts (m/s, about 130 mph). */
const START_SPEED = 60;
const MIN_SPEED = 4;
const MAX_SPEED = 2500;
/** Each wheel notch multiplies the cruise speed by this. */
const WHEEL_STEP = 1.25;
const FAST = 5;
const SLOW = 0.2;
/** Look: radians per CSS pixel dragged, and per second with the arrow keys. */
const DRAG_LOOK = 0.004;
const KEY_LOOK = 1.6;
const PITCH_LIMIT = 1.5;
/** Velocity eases toward the keys with this time constant (s), so starts and stops glide. */
const EASE_TAU = 0.12;
/** The shadow frustum (about 240 m across) follows a point this far ahead of the camera. */
const FOCUS_AHEAD = 70;
const HUD_EVERY = 0.2;
/** The camera never goes closer than this to the ground or the water (m): no flying out of the world. */
const FLOOR_CLEARANCE = 2;

/** Keys fly mode owns while active; the game never sees them (no driving, Enter, Tab or map peek). */
const OWNED = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'KeyC', 'Space', 'ShiftLeft', 'ShiftRight',
  'AltLeft', 'AltRight', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'KeyR', 'Tab', 'Enter', 'KeyT',
]);

const STYLE = `
  body.flying #hud { display: none; }
  #fly { position: fixed; left: 50%; top: 16px; transform: translateX(-50%); zoom: var(--ui, 1); z-index: 6;
    padding: 8px 14px 9px; border-radius: 10px; background: #0b0b0dd9; border: 2px solid #f2b33d;
    color: #fff; font: 700 13px/1.45 system-ui, sans-serif; text-align: center; pointer-events: none;
    white-space: nowrap; }
  #fly b { color: #f2b33d; letter-spacing: 0.1em; margin-right: 8px; }
  #fly .where { font-weight: 800; font-size: 16px; }
  #fly .keys { opacity: 0.75; font-weight: 600; font-size: 11.5px; }
  #fly kbd { font: inherit; padding: 0 4px; border-radius: 3px; background: #ffffff26; }
`;

export interface FlyHud {
  /** Neighbourhood and street under the camera, for the readout. */
  where(x: number, z: number, dx: number, dz: number): string;
  /** Ground or water surface height under (x, z), whichever is higher. */
  groundAt(x: number, z: number): number;
}

/**
 * The flying itself, shared by fly mode and photo mode: a free camera whose velocity glides toward
 * what the controls ask, that looks by yaw and pitch, and never goes below the ground or the water.
 */
export class FlyRig {
  yaw = 0;
  pitch = 0;
  readonly position = new THREE.Vector3();
  readonly velocity = new THREE.Vector3();
  /** Unit view direction, refreshed by `step`. */
  readonly forward = new THREE.Vector3(0, 0, 1);
  private readonly right = new THREE.Vector3();
  private readonly want = new THREE.Vector3();
  private readonly aim = new THREE.Vector3();

  constructor(private readonly groundAt: (x: number, z: number) => number) {}

  /** Take over from wherever `camera` is and looks, at rest. */
  from(camera: THREE.Camera): void {
    this.position.copy(camera.position);
    camera.getWorldDirection(this.forward);
    this.yaw = Math.atan2(this.forward.x, this.forward.z);
    this.pitch = Math.asin(THREE.MathUtils.clamp(this.forward.y, -1, 1));
    this.velocity.set(0, 0, 0);
  }

  look(dYaw: number, dPitch: number): void {
    this.yaw -= dYaw;
    this.pitch = THREE.MathUtils.clamp(this.pitch - dPitch, -PITCH_LIMIT, PITCH_LIMIT);
  }

  /**
   * Fly for `dt` seconds: `ahead` along the view, `side` to its right and `rise` straight up (each
   * -1..1, the sum capped at full speed) at `speed` m/s, then point `camera` along the view.
   */
  step(dt: number, ahead: number, side: number, rise: number, speed: number, camera: THREE.Camera): void {
    this.forward.set(Math.sin(this.yaw) * Math.cos(this.pitch), Math.sin(this.pitch), Math.cos(this.yaw) * Math.cos(this.pitch));
    // Right of the view in map space, level with the ground.
    this.right.set(-Math.cos(this.yaw), 0, Math.sin(this.yaw));
    this.want.set(0, 0, 0).addScaledVector(this.forward, ahead).addScaledVector(this.right, side);
    this.want.y += rise;
    if (this.want.lengthSq() > 1) this.want.normalize();
    this.want.multiplyScalar(speed);
    this.velocity.lerp(this.want, 1 - Math.exp(-dt / EASE_TAU));
    this.position.addScaledVector(this.velocity, dt);
    const floor = this.groundAt(this.position.x, this.position.z) + FLOOR_CLEARANCE;
    if (this.position.y < floor) {
      this.position.y = floor;
      if (this.velocity.y < 0) this.velocity.y = 0;
    }
    camera.position.copy(this.position);
    camera.up.set(0, 1, 0);
    camera.lookAt(this.aim.copy(this.position).add(this.forward));
  }
}

export class FlyCam {
  active = false;
  /** Cruise speed (m/s); the wheel changes it and it is kept between flights. */
  speed = START_SPEED;
  /** Fired with the camera's ground position and heading when T is pressed. */
  onDrop?: (x: number, z: number, yaw: number) => void;
  onToggle?: (active: boolean) => void;

  private readonly rig: FlyRig;
  private readonly focusPoint = new THREE.Vector3();
  private readonly keys = new Set<string>();
  private dragging: number | null = null;
  private lastX = 0;
  private lastY = 0;
  private hudTimer = 0;
  private readonly el: HTMLDivElement;

  constructor(
    private readonly camera: THREE.PerspectiveCamera,
    private readonly surface: HTMLElement,
    /** True while something else owns the keys (menu, full map, a challenge card). */
    private readonly blocked: () => boolean,
    private readonly hud: FlyHud,
  ) {
    this.rig = new FlyRig(hud.groundAt);
    const style = document.createElement('style');
    style.textContent = STYLE;
    document.head.append(style);
    this.el = document.createElement('div');
    this.el.id = 'fly';
    this.el.hidden = true;
    document.body.append(this.el);

    // Window capture runs before every other key and pointer listener (input, minimap, chase camera),
    // so stopping propagation here keeps the owned keys and the look drag away from them.
    addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLElement && e.target.closest('input, select, textarea')) return;
      if (this.blocked()) return;
      if (e.code === 'KeyF' && !e.repeat && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        e.stopPropagation();
        this.toggle();
        return;
      }
      if (!this.active || !OWNED.has(e.code) || e.metaKey || e.ctrlKey) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.code === 'KeyT' && !e.repeat) {
        this.onDrop?.(this.rig.position.x, this.rig.position.z, this.rig.yaw);
        this.toggle();
        return;
      }
      this.keys.add(e.code);
    }, { capture: true });
    addEventListener('keyup', (e) => { this.keys.delete(e.code); }, { capture: true });
    addEventListener('blur', () => { this.keys.clear(); this.dragging = null; });

    addEventListener('pointerdown', (e) => {
      if (!this.active || this.blocked() || e.target !== this.surface) return;
      e.stopPropagation();
      this.dragging = e.pointerId;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.surface.setPointerCapture(e.pointerId);
    }, { capture: true });
    addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.dragging) return;
      e.stopPropagation();
      this.rig.look((e.clientX - this.lastX) * DRAG_LOOK, (e.clientY - this.lastY) * DRAG_LOOK);
      this.lastX = e.clientX;
      this.lastY = e.clientY;
    }, { capture: true });
    const release = (e: PointerEvent) => {
      if (e.pointerId !== this.dragging) return;
      e.stopPropagation();
      this.dragging = null;
    };
    addEventListener('pointerup', release, { capture: true });
    addEventListener('pointercancel', release, { capture: true });
    addEventListener('dblclick', (e) => { if (this.active) e.stopPropagation(); }, { capture: true });
    addEventListener('wheel', (e) => {
      if (!this.active || this.blocked() || e.target !== this.surface) return;
      e.preventDefault();
      e.stopPropagation();
      const notches = Math.max(-4, Math.min(4, -e.deltaY / 100));
      this.speed = THREE.MathUtils.clamp(this.speed * WHEEL_STEP ** notches, MIN_SPEED, MAX_SPEED);
      this.hudTimer = 0;
    }, { capture: true, passive: false });
  }

  /** Where the shadows should centre while flying: a little ahead of the camera. */
  get focus(): THREE.Vector3 {
    return this.focusPoint.copy(this.rig.position).addScaledVector(this.rig.forward, FOCUS_AHEAD);
  }

  toggle(): void {
    this.active = !this.active;
    this.keys.clear();
    this.dragging = null;
    if (this.active) {
      this.rig.from(this.camera);
      this.hudTimer = 0;
    }
    document.body.classList.toggle('flying', this.active);
    this.el.hidden = !this.active;
    this.onToggle?.(this.active);
  }

  /** Real (unpaused) frame time: fly mode moves even though the game clock is stopped. */
  update(dt: number): void {
    if (!this.active) return;
    if (this.blocked()) dt = 0;
    const k = (code: string) => (this.keys.has(code) ? 1 : 0);
    this.rig.look((k('ArrowRight') - k('ArrowLeft')) * KEY_LOOK * dt, (k('ArrowDown') - k('ArrowUp')) * KEY_LOOK * dt);
    const boost = (this.keys.has('ShiftLeft') || this.keys.has('ShiftRight') ? FAST : 1) *
      (this.keys.has('AltLeft') || this.keys.has('AltRight') ? SLOW : 1);
    this.rig.step(dt, k('KeyW') - k('KeyS'), k('KeyD') - k('KeyA'),
      Math.max(k('KeyE'), k('Space')) - Math.max(k('KeyQ'), k('KeyC')), this.speed * boost, this.camera);
    const { position, forward } = this.rig;

    this.hudTimer -= dt;
    if (this.hudTimer <= 0) {
      this.hudTimer = HUD_EVERY;
      const moving = this.rig.velocity.length();
      this.el.innerHTML =
        `<div class="where"><b>FLY</b>${this.hud.where(position.x, position.z, forward.x, forward.z)}</div>` +
        `<div>${Math.round(this.speed)} m/s cruise · ${Math.round(moving * 2.237)} mph now · ${Math.round(position.y)} m up</div>` +
        '<div class="keys"><kbd>WASD</kbd> fly · <kbd>E</kbd>/<kbd>Space</kbd> up · <kbd>Q</kbd>/<kbd>C</kbd> down · ' +
        '<kbd>Shift</kbd> ×5 · <kbd>Alt</kbd> slow · wheel speed · drag look · <kbd>T</kbd> drop taxi here · <kbd>F</kbd> back</div>';
    }
  }
}
