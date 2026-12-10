import * as THREE from 'three';

/** Trauma lost per second; a full-strength kick fades out in ~0.7 s. */
const TRAUMA_DECAY = 1.5;
/** Camera displacement (m) and roll (deg) at full trauma. */
const SHAKE_POS = 0.35;
const SHAKE_ROLL = 2;
/**
 * Axis weights. Their vector length is 0.92, so the combined offset never exceeds SHAKE_POS
 * even when all three noise channels peak together.
 */
const SHAKE_X = 0.72;
const SHAKE_Y = 0.48;
const SHAKE_Z = 0.3;
/** Below this the shake is invisible: snap it off so the camera stops being nudged. */
const SHAKE_CUTOFF = 0.0015;

/** Speed lines start at this speed (m/s) and reach full intensity at the taxi's top speed. */
const LINE_ON_SPEED = 30;
const LINE_FULL_SPEED = 56;
/** Fresnel streaks drawn per frame; they are recycled, never allocated after construction. */
const STREAKS = 64;
/** Where a streak starts, as a fraction of the half-diagonal. */
const STREAK_START = 0.4;
const STREAK_FAR = 1.15;
/**
 * Hard inner limit (fraction of the half-diagonal) for a streak's tail. 0.36 of the
 * half-diagonal is larger than half of the central 35% box even at its corners, so no streak
 * ever touches the middle of the screen.
 */
const STREAK_CLEAR = 0.36;
/** White at 5-25% opacity: visible against the road, never a whiteout. */
const STREAK_ALPHA_MIN = 0.05;
const STREAK_ALPHA_MAX = 0.25;
const STREAK_BOOST = 0.3;
const STREAK_WIDTH = 1.4;

/** Slow-mo ease-in, ease-out, default scale, and the floor below which time must never go. */
const SLOW_IN = 0.08;
const SLOW_OUT = 0.25;
const SLOW_SCALE = 0.35;
const SLOW_FLOOR = 0.05;
/**
 * Bullet time (a big jump's apex): a slower, held slow-mo the caller steers frame by frame. Ease
 * in and out (real s) and the scale at full depth.
 */
const BULLET_IN = 0.35;
const BULLET_OUT = 0.3;
const BULLET_SCALE = 0.3;
/** Boost widens the lens by this much (deg), easing in and out with this time constant (s). */
const BOOST_FOV = 6;
const FOV_TAU = 0.22;

/** Screen-space pop text: life (s) and the size of the pool. */
const POP_LIFE = 0.9;
const POP_POOL = 8;
/** Pixels the text rises over its life. */
const POP_RISE = 54;
const POP_COLOR = '#ffd23f';

const JUICE_STYLE = `
  /* Speed lines sit between the 3D scene and the HUD: the HUD is a later sibling with a
     higher stacking level, so its glass panels stay crisp over the streaks. */
  #juice-lines { position: fixed; inset: 0; z-index: 1; pointer-events: none; overflow: hidden; }
  #juice-lines > canvas { display: block; width: 100%; height: 100%; }
  #hud { z-index: 2; }
  #juice-pops { position: fixed; inset: 0; z-index: 3; pointer-events: none; overflow: hidden; }
  .juice-pop { position: absolute; left: 0; top: 0; font: italic 900 calc(30px * var(--ui, 1)) Rubik, Impact, sans-serif; color: ${POP_COLOR}; -webkit-text-stroke: calc(7px * var(--ui, 1)) #000; paint-order: stroke fill; white-space: nowrap; opacity: 0; transform-origin: 50% 100%; will-change: transform, opacity; }
`;

/**
 * Game feel: camera trauma shake, speed streaks, a boost FOV kick, short slow-mo, bullet time, and
 * screen-space money text. One instance per page; it builds its own overlay canvas and pop
 * layer, so the host only has to call the methods below at the right moments.
 *
 * Every value is driven by real (unscaled) dt; only `timeScale` is meant for the simulation.
 */
export class Juice {
  /** Fov kick, in degrees, that `apply` adds on top of the chase camera's fov. */
  private fovKick = 0;

  /** 0..1 shake energy; the visible shake is its square. */
  private trauma = 0;
  /** Seconds of slow-mo hold left, the scale being eased to, and how far in the ease we are. */
  private slowHold = 0;
  private slowTarget = 1;
  private slowAmount = 0;
  private scale = 1;
  /** Bullet time asked for this frame, and how far into it we are (0..1, linear: see `bulletAmount`). */
  private bulletOn = false;
  private bulletLevel = 0;
  /** Real seconds since construction: drives the smooth shake noise. */
  private clock = 0;
  /** The offset `apply` added last frame, removed before this frame's offset goes on. */
  private readonly offset = new THREE.Vector3();
  private lastRoll = 0;
  private shookLastFrame = false;

  private readonly lines: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  /** Half the screen diagonal in CSS px: streak radii are fractions of it. */
  private halfDiag = 1;
  private linesHidden = true;
  private readonly streakDirX = new Float32Array(STREAKS);
  private readonly streakDirY = new Float32Array(STREAKS);
  private readonly streakRadius = new Float32Array(STREAKS);
  private readonly streakLength = new Float32Array(STREAKS);
  private readonly streakSpeed = new Float32Array(STREAKS);

  private readonly popLayer: HTMLDivElement;
  private readonly popEls: HTMLDivElement[] = [];
  private readonly popWorld: THREE.Vector3[] = [];
  private readonly popAge = new Float32Array(POP_POOL);
  private readonly popLive = new Uint8Array(POP_POOL);
  private popCursor = 0;
  private popsAlive = 0;
  private readonly projected = new THREE.Vector3();

  constructor(readonly camera: THREE.PerspectiveCamera) {
    const style = document.createElement('style');
    style.textContent = JUICE_STYLE;
    document.head.append(style);

    const layer = document.createElement('div');
    layer.id = 'juice-lines';
    this.lines = document.createElement('canvas');
    layer.append(this.lines);
    document.body.insertBefore(layer, document.body.firstElementChild);

    const ctx = this.lines.getContext('2d');
    if (!ctx) throw new Error('Juice: no 2d canvas context');
    this.ctx = ctx;

    this.popLayer = document.createElement('div');
    this.popLayer.id = 'juice-pops';
    document.body.append(this.popLayer);
    for (let i = 0; i < POP_POOL; i++) {
      const el = document.createElement('div');
      el.className = 'juice-pop';
      this.popLayer.append(el);
      this.popEls.push(el);
      this.popWorld.push(new THREE.Vector3());
    }

    for (let i = 0; i < STREAKS; i++) {
      const angle = Math.random() * Math.PI * 2;
      this.streakDirX[i] = Math.cos(angle);
      this.streakDirY[i] = Math.sin(angle);
      this.streakRadius[i] = STREAK_START + Math.random() * 0.75;
      this.streakLength[i] = 0.05 + Math.random() * 0.075;
      this.streakSpeed[i] = 0.65 + Math.random() * 0.9;
    }

    addEventListener('resize', this.resize);
    this.resize();
  }

  /** Camera shake impulse, 0..1 (a light curb tap ~0.15, a wall at speed 1). Impulses add and decay. */
  kick(strength: number): void {
    if (!(strength > 0)) return;
    this.trauma = Math.min(1, this.trauma + strength);
  }

  /** Briefly slow time (big air, a x5 streak): returns nothing; read timeScale each frame. */
  slowMo(seconds: number, scale = SLOW_SCALE): void {
    if (!(seconds > 0)) return;
    const want = scale > 0 ? Math.max(SLOW_FLOOR, Math.min(scale, 1)) : SLOW_FLOOR;
    // Calling it again mid-slow-mo extends the hold; the scale is the smallest one asked for,
    // never a product, so time never stacks further down.
    this.slowTarget = this.slowHold > 0 ? Math.min(this.slowTarget, want) : want;
    this.slowHold = Math.max(this.slowHold, seconds);
  }

  /**
   * Bullet time: call every frame, `on` while it should hold. Unlike slowMo it eases in slowly and
   * holds exactly as long as it is asked for, then eases out.
   */
  bullet(on: boolean): void {
    this.bulletOn = on;
  }

  /** 0..1 eased depth of bullet time, for the camera swing and the letterbox. */
  get bulletAmount(): number {
    const b = this.bulletLevel;
    return b * b * (3 - 2 * b);
  }

  /** 0..1 multiplier the game applies to its simulation dt (1 normally; eases back after slowMo). */
  get timeScale(): number {
    return this.scale;
  }

  /** Call every frame with REAL (unscaled) dt. speed in m/s, boosting true while a speed boost is active. */
  update(dt: number, speed: number, boosting: boolean): void {
    if (!(dt > 0)) return;
    this.clock += dt;
    this.trauma = Math.max(0, this.trauma - TRAUMA_DECAY * dt);

    // Slow-mo: ease to the target in SLOW_IN, hold, then ease back to 1 over SLOW_OUT.
    if (this.slowHold > 0) {
      this.slowHold = Math.max(0, this.slowHold - dt);
      this.slowAmount = Math.min(1, this.slowAmount + dt / SLOW_IN);
    } else if (this.slowAmount > 0) {
      this.slowAmount = Math.max(0, this.slowAmount - dt / SLOW_OUT);
      if (this.slowAmount === 0) this.slowTarget = 1;
    }
    const eased = this.slowAmount * this.slowAmount * (3 - 2 * this.slowAmount);
    this.bulletLevel = this.bulletOn ? Math.min(1, this.bulletLevel + dt / BULLET_IN) : Math.max(0, this.bulletLevel - dt / BULLET_OUT);
    // The deeper of the two wins; they never multiply.
    this.scale = Math.min(1 + (this.slowTarget - 1) * eased, 1 + (BULLET_SCALE - 1) * this.bulletAmount);

    // Boost widens the lens: a smooth exponential ease both ways, so tapping boost doesn't pump.
    const fovTarget = boosting ? BOOST_FOV : 0;
    this.fovKick += (fovTarget - this.fovKick) * (1 - Math.exp(-dt / FOV_TAU));
    if (this.fovKick < 0.01 && !boosting) this.fovKick = 0;

    this.drawStreaks(dt, speed, boosting);
    this.movePops(dt);
  }

  /** Call after the chase camera has positioned the camera, before rendering: adds shake and boost FOV kick. */
  apply(camera: THREE.PerspectiveCamera): void {
    // The chase camera rebuilds the projection from its own fov every frame, so the kick has to
    // go back on every frame too (baking it only on change let it snap off mid-boost). It's
    // taken back out of `camera.fov` once the matrix has it: nothing accumulates across frames.
    if (this.fovKick > 0) {
      const base = camera.fov;
      camera.fov = base + this.fovKick;
      camera.updateProjectionMatrix();
      camera.fov = base;
    }

    // Undo last frame's offset first, so the shake stays centred on wherever the chase camera
    // put the camera this frame instead of feeding its own wobble back into the follow lerp.
    if (this.shookLastFrame) {
      camera.position.sub(this.offset);
      camera.rotateZ(-this.lastRoll);
      this.shookLastFrame = false;
    }

    const shake = this.trauma * this.trauma;
    if (shake < SHAKE_CUTOFF) {
      this.offset.set(0, 0, 0);
      this.lastRoll = 0;
      return;
    }

    // Smooth noise: three incommensurate sines per axis (roughly 1-4 Hz), not per-frame jitter.
    const t = this.clock;
    const nx = Math.sin(t * 11.3) * 0.62 + Math.sin(t * 23.7 + 1.7) * 0.38;
    const ny = Math.sin(t * 8.9 + 2.3) * 0.6 + Math.sin(t * 19.1 + 0.6) * 0.4;
    const nz = Math.sin(t * 6.1 + 4.1) * 0.7 + Math.sin(t * 15.7 + 2.9) * 0.3;
    const nr = Math.sin(t * 7.7 + 0.4) * 0.65 + Math.sin(t * 17.3 + 3.1) * 0.35;

    const pos = SHAKE_POS * shake;
    this.offset.set(nx * SHAKE_X * pos, ny * SHAKE_Y * pos, nz * SHAKE_Z * pos);
    camera.position.add(this.offset);
    this.lastRoll = THREE.MathUtils.degToRad(SHAKE_ROLL) * shake * nr;
    camera.rotateZ(this.lastRoll);
    this.shookLastFrame = true;
  }

  /** Screen-space pop text at a world point (e.g. '+$4.80', 'x3!'): rises, scales, fades. */
  pop(text: string, world: THREE.Vector3, color = POP_COLOR): void {
    const slot = this.popCursor;
    this.popCursor = (slot + 1) % POP_POOL;
    const el = this.popEls[slot];
    if (!this.popLive[slot]) this.popsAlive++;
    this.popWorld[slot].copy(world);
    this.popAge[slot] = 0;
    this.popLive[slot] = 1;
    el.textContent = text;
    el.style.color = color;
    el.style.opacity = '1';
    this.placePop(slot, 0);
  }

  private readonly resize = () => {
    const w = Math.max(1, innerWidth);
    const h = Math.max(1, innerHeight);
    if (this.lines.width === w && this.lines.height === h) return;
    // CSS pixels, not device pixels: a 2x backing store would quadruple the clear cost for
    // 1px lines nobody can resolve anyway.
    this.lines.width = w;
    this.lines.height = h;
    this.halfDiag = Math.hypot(w, h) / 2;
    this.linesHidden = true; // resizing the canvas cleared it
  };

  /** Radial white streaks racing out from the screen centre, one path per frame. */
  private drawStreaks(dt: number, speed: number, boosting: boolean): void {
    const ctx = this.ctx;
    if (speed < LINE_ON_SPEED) {
      if (!this.linesHidden) {
        ctx.clearRect(0, 0, this.lines.width, this.lines.height);
        this.linesHidden = true;
      }
      return;
    }
    const intensity = Math.min(1, THREE.MathUtils.smoothstep(speed, LINE_ON_SPEED, LINE_FULL_SPEED) + (boosting ? STREAK_BOOST : 0));
    this.linesHidden = false;
    const w = this.lines.width;
    const h = this.lines.height;
    const cx = w / 2;
    const cy = h / 2;
    const diag = this.halfDiag;
    // Streaks cross the screen in roughly half a second at full tilt.
    const travel = (0.35 + intensity * 0.9) * dt;

    ctx.clearRect(0, 0, w, h);
    const fade = 0.7 + 0.6 * intensity;
    ctx.globalAlpha = STREAK_ALPHA_MIN + (STREAK_ALPHA_MAX - STREAK_ALPHA_MIN) * intensity;
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = STREAK_WIDTH;
    ctx.beginPath();
    for (let i = 0; i < STREAKS; i++) {
      let r = this.streakRadius[i] + travel * this.streakSpeed[i];
      if (r > STREAK_FAR) r = STREAK_START + (r - STREAK_FAR);
      this.streakRadius[i] = r;
      const head = r * diag;
      const tail = Math.max(STREAK_CLEAR, r - this.streakLength[i] * fade) * diag;
      const dx = this.streakDirX[i];
      const dy = this.streakDirY[i];
      ctx.moveTo(cx + dx * tail, cy + dy * tail);
      ctx.lineTo(cx + dx * head, cy + dy * head);
    }
    ctx.stroke();
  }

  /** Age the pop pool and keep each live label over its world point. */
  private movePops(dt: number): void {
    if (this.popsAlive === 0) return;
    // The game renders before or after this call depending on where it sits in the frame; make
    // sure the camera matrices are current so the labels land on the car this frame.
    this.camera.updateMatrixWorld();
    for (let i = 0; i < POP_POOL; i++) {
      if (!this.popLive[i]) continue;
      const age = this.popAge[i] + dt;
      if (age >= POP_LIFE) {
        this.popLive[i] = 0;
        this.popsAlive--;
        this.popEls[i].style.opacity = '0';
        continue;
      }
      this.popAge[i] = age;
      this.placePop(i, age);
    }
  }

  private placePop(slot: number, age: number): void {
    const v = this.projected.copy(this.popWorld[slot]).project(this.camera);
    const el = this.popEls[slot];
    if (v.z > 1 || v.z < -1) {
      el.style.opacity = '0';
      return;
    }
    const t = age / POP_LIFE;
    const rise = 1 - (1 - t) * (1 - t);
    const x = (v.x * 0.5 + 0.5) * innerWidth;
    const y = (-v.y * 0.5 + 0.5) * innerHeight;
    const scale = 0.7 + 0.5 * rise;
    el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -100%) translateY(${(-POP_RISE * rise).toFixed(1)}px) scale(${scale.toFixed(3)})`;
    if (t > 0.65) el.style.opacity = ((1 - (t - 0.65) / 0.35)).toFixed(2);
  }
}
