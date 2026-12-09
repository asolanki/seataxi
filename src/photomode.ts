import * as THREE from 'three';
import { FlyRig } from './flycam';
import { canShareFile, copy, download, drawWordmark, fileName, loadShareFonts, shareFile, toBlob } from './share';
import { Group } from './scenerykit';

/**
 * Photo mode: the shift stops on one frame. From the pause menu or P: the simulation freezes (cars,
 * people, rain, the water and the clouds), every HUD goes, and the camera is yours, orbiting the
 * taxi (drag, wheel, pinch) or flying free (WASD or two fingers, the debug fly camera's own rig) on
 * a leash to the taxi. A few dials: lens, the hour within the shift, a focus blur that keeps the
 * taxi sharp, a letterbox frame and the wordmark in a corner. The shutter renders one frame at the
 * screen's full resolution, or twice it, and saves it as a PNG; on phones it goes to the share sheet.
 *
 * Nothing here runs per frame unless photo mode is on, and the focus blur costs nothing until
 * its dial leaves zero. Trees, lamps and street kits standing between the lens and the taxi are
 * hidden while they do.
 */

/** A tree is its trunk and its crown: hiding either hides both. */
const TREE_GROUPS: readonly number[] = [Group.Trunk, Group.Fir, Group.Leafy];

export interface PhotoHost {
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  /** What the orbit circles and the focus blur keeps sharp: the taxi. */
  readonly subject: THREE.Object3D;
  /** Ground or water height under (x, z), whichever is higher. */
  groundAt(x: number, z: number): number;
  /** Free distance from `from` along the unit `dir` before a wall or the ground, up to `max` (m). */
  reach(from: THREE.Vector3, dir: THREE.Vector3, max: number): number;
  /** Each tree, post or street kit the segment from `a` to `b` passes through: fn(group, x, z). */
  between(a: THREE.Vector3, b: THREE.Vector3, fn: (group: number, x: number, z: number) => void): void;
  /** Hide the instance of scenery `group` standing at (x, z); returns what puts it back. */
  hideScenery(group: number, x: number, z: number): (() => void) | null;
  /** 0 = day … 1 = night. Photo mode nudges it and puts it back. */
  getNight(): number;
  setNight(n: number): void;
  /** Draw the finished frame (the post chain) into `out`, or the canvas. */
  draw(out: THREE.WebGLRenderTarget | null): void;
  /** The depth `draw` rendered with, for the focus blur. */
  depth(): THREE.DepthTexture;
  /** Size the post chain for a `width` × `height` (device pixels) render; the canvas keeps its own size. */
  postSize(width: number, height: number): void;
  /** True while something else owns the screen (the full map, a challenge card, the statement). */
  blocked(): boolean;
  /** Close the pause menu if it is open; true if it was. */
  leaveMenu(): boolean;
  /** Open the pause menu again (photo mode was entered from it). */
  backToMenu(): void;
}

/** Orbit: metres from the taxi's roof, the camera's height angle (rad), and their limits. */
const ORBIT_TARGET_UP = 1.1;
const ORBIT_MIN = 3;
const ORBIT_MAX = 60;
const ORBIT_ELEVATION_MIN = -0.12;
const ORBIT_ELEVATION_MAX = 1.45;
/** Where the orbit starts: the chase camera's bearing, but within these distances (m) and heights (rad) of a taxi portrait. */
const START_MIN = 5.5;
const START_MAX = 9;
const START_LOW = 0.1;
const START_HIGH = 0.42;
/** Half the taxi's length (m): the lens keeps clear sight of its middle and both ends. */
const TAXI_HALF_LENGTH = 2;
/** Drag: radians per CSS pixel; arrow keys: radians per second; each wheel notch scales the distance by this. */
const DRAG_TURN = 0.006;
const KEY_TURN = 1.4;
const WHEEL_ZOOM = 1.12;
/** The orbit eases toward the distance asked for (s). */
const ZOOM_TAU = 0.08;
/** Fly: m/s cruising, Shift and Alt multipliers, and how far from the taxi the camera may roam (m). */
const FLY_SPEED = 7;
const FLY_FAST = 4;
const FLY_SLOW = 0.25;
const LEASH = 300;
/** Two-finger flight: metres per CSS pixel of pinch and of drag. */
const PINCH_MOVE = 0.06;
const PAN_MOVE = 0.03;
/** Lens dial (vertical field of view, degrees) and the wheel's step while flying. */
const FOV_MIN = 15;
const FOV_MAX = 95;
const WHEEL_FOV = 1.08;
/** The hour dial: its full swing, as minutes either side and as a share of the day-to-night light. */
const HOUR_MINUTES = 90;
const HOUR_NIGHT = 0.45;
/** Focus blur: the widest circle of confusion at full dial, in pixels of a 1080-line image. */
const BLUR_RADIUS = 16;
/** The letterbox: 2.39:1 on a landscape screen, 4:5 on a portrait one. */
const CINE = 2.39;
const PORTRAIT = 0.8;
/** Wordmark height as a share of the image's short side, and its margin as a share of that height. */
const MARK_SHARE = 0.036;
const MARK_PAD = 0.75;
/** The biggest picture the shutter makes (pixels): past this the MSAA buffers alone run to gigabytes. */
const MAX_PIXELS_DESKTOP = 12e6;
const MAX_PIXELS_PHONE = 6e6;
const MAX_SIDE = 8192;
const COARSE = matchMedia('(pointer: coarse)').matches;
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)');

const SHARE_TEXT = 'Stopped the taxi for one photo. SeaTaxi logged it as idle time.';

/** Keys photo mode reads itself; every other key is kept from the game while it is on. */
const MOVE_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'KeyC', 'Space', 'ShiftLeft', 'ShiftRight',
  'AltLeft', 'AltRight', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const FLY_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'KeyC', 'Space']);

const BLUR_FRAG = /* glsl */ `
  uniform sampler2D tColor;
  uniform sampler2D tDepth;
  uniform float near, far, focus, radius;
  uniform vec2 texel;
  varying vec2 vUv;
  float lin(float d) {
    float z = d * 2.0 - 1.0;
    return (2.0 * near * far) / (far + near - z * (far - near));
  }
  // Circle of confusion in pixels: a thin lens focused on the taxi, capped at the full radius.
  float coc(float z) { return radius * min(abs(1.0 - focus / z), 1.0); }
  const int TAPS = 48;
  void main() {
    float zc = lin(texture2D(tDepth, vUv).x);
    float cc = coc(zc);
    vec3 sum = texture2D(tColor, vUv).rgb;
    float weight = 1.0;
    for (int i = 0; i < TAPS; i++) {
      // A Vogel disc: even coverage at any tap count.
      float r = sqrt((float(i) + 0.5) / float(TAPS)) * radius;
      float a = float(i) * 2.39996323;
      vec2 uv = vUv + vec2(cos(a), sin(a)) * r * texel;
      float zs = lin(texture2D(tDepth, uv).x);
      // A blurred foreground spills over everything; a background sample never spills over something nearer and sharper.
      float c = zs > zc ? min(coc(zs), cc) : coc(zs);
      float w = smoothstep(r - 1.5, r + 0.5, c);
      sum += texture2D(tColor, uv).rgb * w;
      weight += w;
    }
    gl_FragColor = vec4(sum / weight, 1.0);
    #include <colorspace_fragment>
  }`;

const STYLE = `
  body.photo > :not(#photo, canvas) { display: none !important; }
  body.photo > canvas { touch-action: none; cursor: grab; }
  body.photo > canvas:active { cursor: grabbing; }
  #photo { position: fixed; inset: 0; z-index: 7; pointer-events: none; color: #eceae4; font: 600 13px/1.3 var(--sign-font); -webkit-user-select: none; user-select: none; }
  #photo[hidden], #photo [hidden] { display: none !important; }
  #photo .ph-overlay { position: absolute; inset: 0; width: 100%; height: 100%; }
  #photo .ph-flash { position: absolute; inset: 0; background: #fff; opacity: 0; }
  #photo .ph-flash.on { animation: ph-flash 320ms ease-out; }
  @keyframes ph-flash { from { opacity: 0.8; } to { opacity: 0; } }
  @media (prefers-reduced-motion: reduce) { #photo .ph-flash.on { animation: none; } }
  #photo button { pointer-events: auto; }
  #photo .ph-panel {
    position: absolute; left: 50%; bottom: calc(12px + env(safe-area-inset-bottom)); transform: translateX(-50%);
    zoom: var(--ui); width: min(780px, calc((100vw - 20px) / var(--ui))); box-sizing: border-box;
    padding: 10px 14px 12px; border-radius: 14px; pointer-events: auto;
    background: linear-gradient(#232327f2, #0e0e11f2); box-shadow: 0 6px 0 #000b, inset 0 0 0 2px #38383d;
  }
  #photo .ph-head { display: flex; align-items: center; gap: 10px; margin-bottom: 9px; }
  #photo .ph-head b { font: 900 19px/1 var(--led-font); color: var(--amber); text-shadow: 0 0 8px #ff8a00; letter-spacing: 0.08em; text-transform: uppercase; white-space: nowrap; }
  #photo .ph-hint { flex: 1 1 auto; min-width: 0; opacity: 0.62; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #photo .ph-head button { padding: 6px 9px 4px; font-size: 12px; }
  #photo .ph-dials { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px 18px; margin-bottom: 10px; }
  #photo .ph-dial { display: grid; grid-template-columns: 1fr auto; align-items: baseline; row-gap: 4px; font-weight: 800; font-size: 12px; letter-spacing: 0.04em; text-transform: uppercase; }
  #photo .ph-dial input { grid-column: 1 / -1; width: 100%; margin: 0; accent-color: var(--amber); }
  #photo .ph-dial output { font: 700 12px/1 var(--mono-font); color: var(--amber); text-transform: none; letter-spacing: 0; white-space: nowrap; }
  #photo .ph-row { display: flex; align-items: center; gap: 8px 14px; flex-wrap: wrap; }
  #photo .ph-check { display: inline-flex; align-items: center; gap: 6px; font-weight: 800; cursor: pointer; }
  #photo .ph-check input { width: 18px; height: 18px; margin: 0; accent-color: var(--amber); }
  #photo .ph-seg { display: inline-flex; }
  #photo .ph-seg button { border-radius: 0; padding: 7px 11px 5px; box-shadow: 0 2px 0 #000; }
  #photo .ph-seg button + button { border-left-width: 0; }
  #photo .ph-seg button:first-child { border-radius: 8px 0 0 8px; }
  #photo .ph-seg button:last-child { border-radius: 0 8px 8px 0; }
  #photo .ph-seg button[aria-pressed="true"] { background: var(--amber); color: #111; }
  #photo .ph-size { font: 500 11px/1 var(--mono-font); opacity: 0.7; white-space: nowrap; }
  #photo .ph-shoot {
    margin-left: auto; display: inline-flex; align-items: center; gap: 8px; padding: 9px 16px 7px;
    background: linear-gradient(#ffd34d, #f2a800); color: #111; font-weight: 900; font-size: 14px;
  }
  #photo .ph-shoot::before { content: ""; width: 12px; height: 12px; border-radius: 50%; background: #d40000; box-shadow: 0 0 0 2px #111; }
  #photo .ph-shoot kbd { background: #111; color: #ffd34d; box-shadow: none; }
  @media (pointer: coarse) { #photo kbd { display: none; } }
  #photo .ph-mini { position: absolute; right: calc(14px + env(safe-area-inset-right)); bottom: calc(14px + env(safe-area-inset-bottom)); display: flex; gap: 10px; zoom: var(--ui); }
  #photo .ph-mini button { width: 52px; height: 52px; padding: 0; border-radius: 50%; font-size: 18px; }
  #photo .ph-mini .ph-mini-shoot { background: radial-gradient(#d40000 0 36%, #ffd34d 38% 100%); }
  #photo .ph-sheet {
    position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); zoom: var(--ui);
    width: min(400px, calc((100vw - 24px) / var(--ui))); box-sizing: border-box; padding: 14px; border-radius: 14px;
    pointer-events: auto; background: linear-gradient(#232327, #0e0e11); box-shadow: 0 8px 0 #000b, inset 0 0 0 2px #38383d;
  }
  #photo .ph-sheet img { display: block; width: 100%; max-height: 46vh; object-fit: contain; border-radius: 6px; background: #000; box-shadow: 0 0 0 2px #000; }
  #photo .ph-sheet p { margin: 10px 0; font-weight: 800; font-size: 14px; }
  #photo .ph-sheet p small { display: block; font: 500 11px/1.4 var(--mono-font); opacity: 0.7; }
  #photo .ph-sheet .ph-row button { flex: 1 1 auto; }
  #photo .ph-sheet .ph-go { background: linear-gradient(#ffd34d, #f2a800); color: #111; }
  @media (max-width: 600px), (max-height: 500px) {
    #photo .ph-panel { padding: 8px 10px 10px; }
    #photo .ph-hint { display: none; }
    #photo .ph-head { margin-bottom: 6px; }
    #photo .ph-dials { gap: 4px 12px; margin-bottom: 8px; }
    #photo .ph-dial { font-size: 11px; }
    #photo .ph-dial output { font-size: 10.5px; }
    #photo .ph-row { gap: 6px 10px; }
    #photo .ph-shoot { flex: 1 1 100%; justify-content: center; }
  }
  @media (max-width: 460px) { #photo .ph-dials { grid-template-columns: 1fr 1fr; } #photo .ph-dial:last-child { grid-column: 1 / -1; } }
`;

const MARKUP = `
  <canvas class="ph-overlay" aria-hidden="true"></canvas>
  <div class="ph-flash" aria-hidden="true"></div>
  <section class="ph-panel" role="dialog" aria-label="Photo mode">
    <div class="ph-head">
      <b>Photo mode</b>
      <span class="ph-hint"></span>
      <button class="ph-hide" type="button">Hide <kbd>H</kbd></button>
      <button class="ph-exit" type="button">Exit <kbd>Esc</kbd></button>
    </div>
    <div class="ph-dials">
      <label class="ph-dial">Lens <output class="ph-fov-out"></output><input class="ph-fov" type="range" min="${FOV_MIN}" max="${FOV_MAX}" step="1" /></label>
      <label class="ph-dial">Hour <output class="ph-hour-out"></output><input class="ph-hour" type="range" min="-100" max="100" step="1" value="0" /></label>
      <label class="ph-dial">Focus blur <output class="ph-blur-out"></output><input class="ph-blur" type="range" min="0" max="100" step="1" value="0" /></label>
    </div>
    <div class="ph-row">
      <span class="ph-seg" role="group" aria-label="Camera">
        <button type="button" data-mode="orbit" aria-pressed="true">Orbit</button><button type="button" data-mode="fly" aria-pressed="false">Fly</button>
      </span>
      <label class="ph-check"><input type="checkbox" class="ph-letterbox" /> Letterbox</label>
      <label class="ph-check"><input type="checkbox" class="ph-mark" checked /> Wordmark</label>
      <span class="ph-seg" role="group" aria-label="Picture size">
        <button type="button" data-scale="1" aria-pressed="true">Screen</button><button type="button" data-scale="2" aria-pressed="false">2×</button>
      </span>
      <span class="ph-size"></span>
      <button class="ph-shoot" type="button">Take photo <kbd>Enter</kbd></button>
    </div>
  </section>
  <div class="ph-mini" hidden>
    <button class="ph-show" type="button" aria-label="Show the photo controls">☰</button>
    <button class="ph-mini-shoot" type="button" aria-label="Take photo"></button>
  </div>
  <section class="ph-sheet" role="dialog" aria-label="Your photo" hidden>
    <img alt="The photo you just took" />
    <p class="ph-said"></p>
    <div class="ph-row">
      <button class="ph-share ph-go" type="button">Share…</button>
      <button class="ph-save" type="button">Save PNG</button>
      <button class="ph-copy" type="button">Copy</button>
      <button class="ph-done" type="button">Back <kbd>Esc</kbd></button>
    </div>
  </section>`;

/** Where the letterbox bars and the wordmark go on a `w` × `h` picture (pixels). */
function frameFor(w: number, h: number, letterbox: boolean) {
  const bar = letterbox ? Math.max(0, Math.round((h - w / (w >= h ? CINE : PORTRAIT)) / 2)) : 0;
  const mark = Math.max(12, Math.round(Math.min(w, h - 2 * bar) * MARK_SHARE));
  const pad = Math.round(mark * MARK_PAD);
  // On a bar tall enough to hold it, the wordmark sits in the black; otherwise in the picture's corner.
  const onBar = bar >= mark * 1.6;
  return { bar, mark, x: w - pad, y: onBar ? h - bar / 2 + mark * 0.36 : h - bar - pad };
}

export class PhotoMode {
  active = false;

  private mode: 'orbit' | 'fly' = 'orbit';
  private fromMenu = false;
  private azimuth = 0;
  private elevation = 0.3;
  private distance = 8;
  private wantDistance = 8;
  private readonly rig: FlyRig;
  private readonly target = new THREE.Vector3();
  private readonly offset = new THREE.Vector3();
  private readonly focusPoint = new THREE.Vector3();
  private readonly keys = new Set<string>();
  /** Touches and the mouse on the canvas, by pointer id: where each was last. */
  private readonly pointers = new Map<number, { x: number; y: number }>();
  private pinch = 0;
  private readonly mid = { x: 0, y: 0 };
  /** Two-finger flight this frame, consumed by `update`. */
  private touchAhead = 0;
  private touchSide = 0;
  private touchRise = 0;

  private savedFov = 62;
  private fov = 62;
  private nightBase = 0;
  private hour = 0;
  private blur = 0;
  private letterbox = false;
  private wordmark = true;
  private scale: 1 | 2 = 1;
  private shooting = false;
  private shot: { blob: Blob; file: File; url: string } | null = null;
  private readonly hiddenGuides: THREE.Object3D[] = [];
  /** Trees, lamps and kits hidden because they stood between the lens and the taxi, by group and position. */
  private readonly blockers = new Map<string, () => void>();
  /** Where the lens and the taxi were when the blockers were last worked out. */
  private readonly clearedLens = new THREE.Vector3(Infinity, 0, 0);
  private readonly clearedTarget = new THREE.Vector3();
  private readonly sight = new THREE.Vector3();
  private readonly heading = new THREE.Vector3();

  /** The world clock (s) photo mode holds still: time spent in photo mode is taken out of it. */
  private now = 0;
  private held = 0;
  private heldAt = 0;
  private enteredAt = 0;

  private blurPass: { material: THREE.ShaderMaterial; scene: THREE.Scene; camera: THREE.OrthographicCamera; target: THREE.WebGLRenderTarget } | null = null;
  private readonly bufferSize = new THREE.Vector2();

  private readonly root: HTMLDivElement;
  private readonly overlay: HTMLCanvasElement;
  private readonly flash: HTMLElement;
  private readonly panel: HTMLElement;
  private readonly hint: HTMLElement;
  private readonly mini: HTMLElement;
  private readonly sheet: HTMLElement;
  private readonly sheetImg: HTMLImageElement;
  private readonly said: HTMLElement;
  private readonly shareButton: HTMLButtonElement;
  private readonly fovInput: HTMLInputElement;
  private readonly fovOut: HTMLOutputElement;
  private readonly hourInput: HTMLInputElement;
  private readonly hourOut: HTMLOutputElement;
  private readonly blurInput: HTMLInputElement;
  private readonly blurOut: HTMLOutputElement;
  private readonly sizeOut: HTMLElement;
  private readonly surface: HTMLCanvasElement;

  constructor(private readonly host: PhotoHost) {
    this.rig = new FlyRig((x, z) => host.groundAt(x, z));
    this.surface = host.renderer.domElement;
    const style = document.createElement('style');
    style.textContent = STYLE;
    document.head.append(style);
    this.root = document.createElement('div');
    this.root.id = 'photo';
    this.root.hidden = true;
    this.root.innerHTML = MARKUP;
    document.body.append(this.root);
    const q = <T extends Element = HTMLElement>(s: string) => this.root.querySelector<T>(s)! as T;
    this.overlay = q<HTMLCanvasElement>('.ph-overlay');
    this.flash = q('.ph-flash');
    this.panel = q('.ph-panel');
    this.hint = q('.ph-hint');
    this.mini = q('.ph-mini');
    this.sheet = q('.ph-sheet');
    this.sheetImg = q<HTMLImageElement>('.ph-sheet img');
    this.said = q('.ph-said');
    this.shareButton = q<HTMLButtonElement>('.ph-share');
    this.fovInput = q<HTMLInputElement>('.ph-fov');
    this.fovOut = q<HTMLOutputElement>('.ph-fov-out');
    this.hourInput = q<HTMLInputElement>('.ph-hour');
    this.hourOut = q<HTMLOutputElement>('.ph-hour-out');
    this.blurInput = q<HTMLInputElement>('.ph-blur');
    this.blurOut = q<HTMLOutputElement>('.ph-blur-out');
    this.sizeOut = q('.ph-size');

    q('.ph-exit').addEventListener('click', () => this.exit());
    q('.ph-hide').addEventListener('click', () => this.showPanel(false));
    q('.ph-show').addEventListener('click', () => this.showPanel(true));
    q('.ph-shoot').addEventListener('click', () => void this.shoot());
    q('.ph-mini-shoot').addEventListener('click', () => void this.shoot());
    q('.ph-done').addEventListener('click', () => this.closeSheet());
    q('.ph-save').addEventListener('click', () => { if (this.shot) download(this.shot.blob, this.shot.file.name); });
    this.shareButton.addEventListener('click', () => { if (this.shot) void shareFile(this.shot.file, SHARE_TEXT); });
    const copyButton = q<HTMLButtonElement>('.ph-copy');
    copyButton.addEventListener('click', async () => {
      if (!this.shot) return;
      const what = await copy(this.shot.blob, SHARE_TEXT);
      copyButton.textContent = what === 'image' ? 'Copied' : what === 'text' ? 'Copied the link' : 'Copy failed';
    });
    for (const b of this.root.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
      b.addEventListener('click', () => this.setMode(b.dataset.mode as 'orbit' | 'fly'));
    }
    for (const b of this.root.querySelectorAll<HTMLButtonElement>('[data-scale]')) {
      b.addEventListener('click', () => { this.scale = b.dataset.scale === '2' ? 2 : 1; this.refreshControls(); });
    }
    q<HTMLInputElement>('.ph-letterbox').addEventListener('change', (e) => { this.letterbox = (e.target as HTMLInputElement).checked; this.drawOverlay(); });
    q<HTMLInputElement>('.ph-mark').addEventListener('change', (e) => { this.wordmark = (e.target as HTMLInputElement).checked; this.drawOverlay(); });
    this.fovInput.addEventListener('input', () => { this.fov = Number(this.fovInput.value); this.refreshControls(); });
    this.hourInput.addEventListener('input', () => { this.hour = Number(this.hourInput.value) / 100; this.applyHour(); this.refreshControls(); });
    this.blurInput.addEventListener('input', () => { this.blur = Number(this.blurInput.value) / 100; this.refreshControls(); });
    addEventListener('resize', () => { if (this.active) { this.drawOverlay(); this.refreshControls(); } });
    this.bindKeys();
    this.bindPointers();
  }

  /** The world clock for the sky and the water: `now` (s) less the time spent in photo mode. */
  time(now: number): number {
    this.now = now;
    return this.active ? this.heldAt : now - this.held;
  }

  /** Where the shadow map should centre: the taxi in orbit, a little ahead of the camera in flight. */
  get focus(): THREE.Vector3 {
    if (this.mode === 'orbit') return this.focusPoint.copy(this.host.subject.position);
    return this.focusPoint.copy(this.rig.position).addScaledVector(this.rig.forward, 40);
  }

  enter(): void {
    if (this.active || this.host.blocked()) return;
    this.fromMenu = this.host.leaveMenu();
    this.active = true;
    this.heldAt = this.now - this.held;
    this.enteredAt = this.now;
    const { camera } = this.host;
    this.savedFov = camera.fov;
    this.fov = Math.round(THREE.MathUtils.clamp(camera.fov, FOV_MIN, FOV_MAX));
    this.nightBase = this.host.getNight();
    this.hour = 0;
    this.hourInput.value = '0';
    // The orbit starts where the chase camera was, brought into a taxi portrait's range.
    this.orbitTarget();
    this.offset.subVectors(camera.position, this.target);
    // A portrait screen is narrow: step back so the whole taxi fits across it.
    const narrow = Math.sqrt(Math.max(1, 1 / camera.aspect));
    this.distance = this.wantDistance = THREE.MathUtils.clamp(this.offset.length() * narrow, START_MIN * narrow, START_MAX * narrow);
    this.azimuth = Math.atan2(this.offset.x, this.offset.z);
    this.elevation = THREE.MathUtils.clamp(Math.asin(this.offset.y / (this.offset.length() || 1)), START_LOW, START_HIGH);
    this.mode = 'orbit';
    this.keys.clear();
    this.pointers.clear();
    for (const o of this.host.scene.children) {
      if (o.userData.guide && o.visible) { o.visible = false; this.hiddenGuides.push(o); }
    }
    document.body.classList.add('photo');
    this.root.hidden = false;
    this.showPanel(true);
    this.closeSheet();
    this.drawOverlay();
    this.refreshControls();
    this.root.querySelector<HTMLButtonElement>('.ph-shoot')!.focus({ preventScroll: true });
  }

  exit(): void {
    if (!this.active) return;
    this.active = false;
    this.held += this.now - this.enteredAt;
    const { camera } = this.host;
    camera.fov = this.savedFov;
    camera.updateProjectionMatrix();
    this.host.setNight(this.nightBase);
    for (const o of this.hiddenGuides) o.visible = true;
    this.showBlockers();
    this.hiddenGuides.length = 0;
    this.keys.clear();
    this.closeSheet();
    document.body.classList.remove('photo');
    this.root.hidden = true;
    (document.activeElement as HTMLElement | null)?.blur?.();
    if (this.fromMenu) this.host.backToMenu();
  }

  /** Real frame time: the camera moves while everything else holds still. */
  update(dt: number): void {
    if (!this.active) return;
    const { camera } = this.host;
    const k = (code: string) => (this.keys.has(code) ? 1 : 0);
    if (camera.fov !== this.fov) {
      camera.fov = this.fov;
      camera.updateProjectionMatrix();
    }
    if (this.mode === 'orbit') {
      // Any flight key takes off from where the orbit is.
      for (const code of FLY_KEYS) if (this.keys.has(code)) { this.setMode('fly'); break; }
    }
    if (this.mode === 'orbit') {
      this.azimuth += (k('ArrowLeft') - k('ArrowRight')) * KEY_TURN * dt;
      this.elevation = THREE.MathUtils.clamp(this.elevation + (k('ArrowUp') - k('ArrowDown')) * KEY_TURN * dt, ORBIT_ELEVATION_MIN, ORBIT_ELEVATION_MAX);
      this.distance += (this.wantDistance - this.distance) * (1 - Math.exp(-dt / ZOOM_TAU));
      this.orbitTarget();
      const flat = Math.cos(this.elevation);
      this.offset.set(Math.sin(this.azimuth) * flat, Math.sin(this.elevation), Math.cos(this.azimuth) * flat);
      // A wall between the taxi and the lens brings the lens in front of it, as the chase camera does.
      const clear = this.host.reach(this.target, this.offset, this.distance + 0.4);
      camera.position.copy(this.target).addScaledVector(this.offset, Math.min(this.distance, Math.max(0.5, clear - 0.45)));
      const floor = this.host.groundAt(camera.position.x, camera.position.z) + 0.4;
      if (camera.position.y < floor) camera.position.y = floor;
      camera.up.set(0, 1, 0);
      camera.lookAt(this.target);
      this.clearView();
      return;
    }
    this.rig.look((k('ArrowRight') - k('ArrowLeft')) * KEY_TURN * dt, (k('ArrowDown') - k('ArrowUp')) * KEY_TURN * dt);
    const speed = FLY_SPEED * (k('ShiftLeft') || k('ShiftRight') ? FLY_FAST : 1) * (k('AltLeft') || k('AltRight') ? FLY_SLOW : 1);
    this.rig.step(dt, k('KeyW') - k('KeyS'), k('KeyD') - k('KeyA'), Math.max(k('KeyE'), k('Space')) - Math.max(k('KeyQ'), k('KeyC')), speed, camera);
    if (this.touchAhead || this.touchSide || this.touchRise) {
      // Two fingers move the camera directly, a step per gesture event, without the glide.
      this.rig.position.addScaledVector(this.rig.forward, this.touchAhead);
      this.rig.position.x += -Math.cos(this.rig.yaw) * this.touchSide;
      this.rig.position.z += Math.sin(this.rig.yaw) * this.touchSide;
      this.rig.position.y = Math.max(this.rig.position.y + this.touchRise, this.host.groundAt(this.rig.position.x, this.rig.position.z) + 1);
      this.touchAhead = this.touchSide = this.touchRise = 0;
    }
    // The leash: the city streams around the taxi, so the camera stays within reach of it.
    this.offset.subVectors(this.rig.position, this.host.subject.position);
    if (this.offset.length() > LEASH) {
      this.rig.position.copy(this.host.subject.position).addScaledVector(this.offset.normalize(), LEASH);
      this.rig.velocity.set(0, 0, 0);
    }
    camera.position.copy(this.rig.position);
  }

  /** The frame, on screen or into `out` (the shutter's): the post chain, through the focus blur when its dial is up. */
  render(out: THREE.WebGLRenderTarget | null = null): void {
    if (this.blur <= 0) { this.host.draw(out); return; }
    const { renderer, camera } = this.host;
    const pass = this.blurPass ??= this.makeBlurPass();
    if (out) this.bufferSize.set(out.width, out.height);
    else renderer.getDrawingBufferSize(this.bufferSize);
    if (pass.target.width !== this.bufferSize.x || pass.target.height !== this.bufferSize.y) pass.target.setSize(this.bufferSize.x, this.bufferSize.y);
    this.host.draw(pass.target);
    const u = pass.material.uniforms;
    u.tDepth.value = this.host.depth();
    u.near.value = camera.near;
    u.far.value = camera.far;
    // The taxi's depth along the view: what the lens is focused on.
    camera.getWorldDirection(this.offset);
    u.focus.value = Math.max(camera.near * 4, this.focusPoint.subVectors(this.host.subject.position, camera.position).dot(this.offset));
    u.radius.value = this.blur * BLUR_RADIUS * (this.bufferSize.y / 1080);
    u.texel.value.set(1 / this.bufferSize.x, 1 / this.bufferSize.y);
    renderer.setRenderTarget(out);
    renderer.render(pass.scene, pass.camera);
    renderer.setRenderTarget(null);
  }

  private makeBlurPass() {
    const target = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.UnsignedByteType, colorSpace: THREE.SRGBColorSpace, depthBuffer: false, stencilBuffer: false,
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    });
    const material = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      uniforms: {
        tColor: { value: target.texture }, tDepth: { value: null }, near: { value: 0.3 }, far: { value: 1000 },
        focus: { value: 10 }, radius: { value: 0 }, texel: { value: new THREE.Vector2() },
      },
      vertexShader: 'varying vec2 vUv; void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: BLUR_FRAG,
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    const quad = new THREE.Mesh(geo, material);
    quad.frustumCulled = false;
    return { material, target, scene: new THREE.Scene().add(quad), camera: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1) };
  }

  private orbitTarget() {
    this.target.copy(this.host.subject.position);
    this.target.y += ORBIT_TARGET_UP;
  }

  /**
   * Hide every tree, lamp and street kit standing between the lens and the taxi (its middle and
   * both ends), and bring back what no longer does. Worked out again only when the lens or the
   * taxi has moved.
   */
  private clearView() {
    const lens = this.host.camera.position;
    if (lens.distanceToSquared(this.clearedLens) < 0.01 && this.target.distanceToSquared(this.clearedTarget) < 0.01) return;
    this.clearedLens.copy(lens);
    this.clearedTarget.copy(this.target);
    this.showBlockers();
    this.heading.set(0, 0, TAXI_HALF_LENGTH).applyQuaternion(this.host.subject.quaternion);
    for (const end of [0, 1, -1]) {
      this.sight.copy(this.target).addScaledVector(this.heading, end);
      this.sight.y -= 0.3;
      this.host.between(lens, this.sight, (group, x, z) => {
        for (const g of TREE_GROUPS.includes(group) ? TREE_GROUPS : [group]) {
          const key = `${g} ${x} ${z}`;
          if (this.blockers.has(key)) continue;
          const undo = this.host.hideScenery(g, x, z);
          if (undo) this.blockers.set(key, undo);
        }
      });
    }
  }

  private showBlockers() {
    for (const undo of this.blockers.values()) undo();
    this.blockers.clear();
    this.clearedLens.set(Infinity, 0, 0);
  }

  private setMode(mode: 'orbit' | 'fly') {
    if (mode === this.mode) return;
    if (mode === 'fly') {
      // A free camera frames whatever it likes: what was hidden for the taxi's sake comes back.
      this.rig.from(this.host.camera);
      this.showBlockers();
    } else {
      // Back to the orbit from wherever the flight left the camera.
      this.orbitTarget();
      this.offset.subVectors(this.host.camera.position, this.target);
      const length = this.offset.length() || 1;
      this.distance = this.wantDistance = THREE.MathUtils.clamp(length, ORBIT_MIN, ORBIT_MAX);
      this.azimuth = Math.atan2(this.offset.x, this.offset.z);
      this.elevation = THREE.MathUtils.clamp(Math.asin(this.offset.y / length), ORBIT_ELEVATION_MIN, ORBIT_ELEVATION_MAX);
    }
    this.mode = mode;
    this.refreshControls();
  }

  private applyHour() {
    this.host.setNight(THREE.MathUtils.clamp(this.nightBase + this.hour * HOUR_NIGHT, 0, 1));
  }

  /** The pixel ratio the shutter renders at: the screen's own (not the game's capped one), or twice it, within the limits. */
  private shotRatio(): number {
    const w = innerWidth, h = innerHeight;
    const gl = this.host.renderer.getContext();
    const side = Math.min(MAX_SIDE, gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
    const pixels = COARSE ? MAX_PIXELS_PHONE : MAX_PIXELS_DESKTOP;
    return Math.min(devicePixelRatio * this.scale, side / Math.max(w, h), Math.sqrt(pixels / (w * h)));
  }

  private refreshControls() {
    this.fovInput.value = String(this.fov);
    // As a full-frame focal length: what a photographer would call this lens.
    this.fovOut.value = `${Math.round(12 / Math.tan(THREE.MathUtils.degToRad(this.fov) / 2))} mm`;
    const minutes = Math.round((this.hour * HOUR_MINUTES) / 5) * 5;
    this.hourOut.value = minutes === 0 ? 'as driven' : `${minutes > 0 ? '+' : '−'}${Math.abs(minutes)} min`;
    this.blurOut.value = this.blur <= 0 ? 'off' : `f/${(1.4 * 16 ** (1 - this.blur)).toFixed(1)}`;
    const ratio = this.shotRatio();
    this.sizeOut.textContent = `${Math.round(innerWidth * ratio)}×${Math.round(innerHeight * ratio)}`;
    for (const b of this.root.querySelectorAll<HTMLButtonElement>('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === this.mode));
    for (const b of this.root.querySelectorAll<HTMLButtonElement>('[data-scale]')) b.setAttribute('aria-pressed', String(Number(b.dataset.scale) === this.scale));
    this.hint.textContent = COARSE
      ? (this.mode === 'orbit' ? 'Drag to circle the taxi · pinch to zoom' : 'Drag to look · pinch to fly ahead · two fingers to slide')
      : (this.mode === 'orbit' ? 'Drag or arrows to circle the taxi · wheel zooms · WASD takes off' : 'WASD fly · E/Q up and down · Shift faster · drag looks · wheel zooms the lens');
  }

  private showPanel(show: boolean) {
    this.panel.hidden = !show;
    this.mini.hidden = show;
  }

  /** The letterbox and the wordmark over the live view, drawn exactly as the shutter will. */
  private drawOverlay() {
    const ratio = Math.min(devicePixelRatio, 2);
    const w = Math.round(innerWidth * ratio), h = Math.round(innerHeight * ratio);
    if (this.overlay.width !== w || this.overlay.height !== h) { this.overlay.width = w; this.overlay.height = h; }
    const ctx = this.overlay.getContext('2d')!;
    ctx.clearRect(0, 0, w, h);
    void loadShareFonts().then(() => {
      if (!this.active) return;
      ctx.clearRect(0, 0, w, h);
      this.decorate(ctx, w, h);
    });
  }

  private decorate(ctx: CanvasRenderingContext2D, w: number, h: number) {
    const f = frameFor(w, h, this.letterbox);
    if (f.bar > 0) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, w, f.bar);
      ctx.fillRect(0, h - f.bar, w, f.bar);
    }
    if (this.wordmark) drawWordmark(ctx, f.x, f.y, f.mark, 'right');
  }

  /** The shutter: one frame at the chosen size, framed and marked, then saved (desktop) or offered to share (phones). */
  private async shoot() {
    if (!this.active || this.shooting) return;
    this.shooting = true;
    try {
      await loadShareFonts();
      if (!this.active) return;
      const { renderer } = this.host;
      const ratio = this.shotRatio();
      const w = Math.round(innerWidth * ratio), h = Math.round(innerHeight * ratio);
      // Offscreen, at the picture's own size: the canvas on screen never changes.
      const target = new THREE.WebGLRenderTarget(w, h, { type: THREE.UnsignedByteType, colorSpace: THREE.SRGBColorSpace, depthBuffer: false, stencilBuffer: false });
      const pixels = new Uint8Array(w * h * 4);
      this.host.postSize(w, h);
      try {
        this.render(target);
        renderer.readRenderTargetPixels(target, 0, 0, w, h, pixels);
      } finally {
        renderer.getDrawingBufferSize(this.bufferSize);
        this.host.postSize(this.bufferSize.x, this.bufferSize.y);
        target.dispose();
      }
      const out = document.createElement('canvas');
      out.width = w;
      out.height = h;
      const ctx = out.getContext('2d')!;
      const image = ctx.createImageData(w, h);
      // GL rows run bottom to top.
      const row = w * 4;
      for (let y = 0; y < h; y++) image.data.set(pixels.subarray((h - 1 - y) * row, (h - y) * row), y * row);
      ctx.putImageData(image, 0, 0);
      this.decorate(ctx, w, h);
      if (!REDUCED.matches) {
        this.flash.classList.remove('on');
        void this.flash.offsetWidth;
        this.flash.classList.add('on');
      }
      const blob = await toBlob(out);
      const name = fileName('photo', 'png');
      const file = new File([blob], name, { type: 'image/png' });
      if (this.shot) URL.revokeObjectURL(this.shot.url);
      this.shot = { blob, file, url: URL.createObjectURL(blob) };
      const shareable = canShareFile(file);
      // A phone's way to the camera roll is the share sheet; a desktop's is the downloads folder.
      if (!COARSE || !shareable) download(blob, name);
      this.openSheet(shareable, out.width, out.height);
    } finally {
      this.shooting = false;
    }
  }

  private openSheet(shareable: boolean, w: number, h: number) {
    if (!this.shot) return;
    this.sheetImg.src = this.shot.url;
    const saved = !COARSE || !shareable;
    this.said.innerHTML = `${saved ? 'Saved to your downloads.' : 'Developed. Share it, or save it to your photos from the sheet.'}<small>${this.shot.file.name} · ${w}×${h}</small>`;
    this.shareButton.hidden = !shareable;
    const copyButton = this.root.querySelector<HTMLButtonElement>('.ph-copy')!;
    copyButton.textContent = 'Copy';
    this.panel.hidden = true;
    this.mini.hidden = true;
    this.sheet.hidden = false;
    (shareable ? this.shareButton : this.root.querySelector<HTMLButtonElement>('.ph-done')!).focus({ preventScroll: true });
  }

  private closeSheet() {
    if (this.sheet.hidden) return;
    this.sheet.hidden = true;
    if (this.active) this.showPanel(true);
  }

  private bindKeys() {
    // Window capture, so the game (driving, Tab, M, the horn) never sees a key while photo mode is on.
    addEventListener('keydown', (e) => {
      if (!this.active) {
        if (e.code === 'KeyP' && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey &&
            !(e.target instanceof HTMLElement && e.target.closest('input, select, textarea'))) {
          if (this.host.blocked()) return;
          e.preventDefault();
          e.stopPropagation();
          this.enter();
        }
        return;
      }
      if (e.metaKey || e.ctrlKey) return;
      e.stopPropagation();
      if (e.code === 'Escape') {
        e.preventDefault();
        if (!this.sheet.hidden) this.closeSheet();
        else this.exit();
        return;
      }
      const inControl = e.target instanceof HTMLElement && e.target.closest('input, button');
      // The dials and buttons keep their own keys (arrows on a slider, Enter on a button, Tab between them).
      if (inControl && /^(Arrow|Enter|Space|Tab|NumpadEnter)/.test(e.code)) return;
      if (e.code === 'Tab' || !this.sheet.hidden) return;
      e.preventDefault();
      if (e.repeat) { if (MOVE_KEYS.has(e.code)) this.keys.add(e.code); return; }
      if (e.code === 'Enter' || e.code === 'NumpadEnter') void this.shoot();
      else if (e.code === 'KeyH') this.showPanel(!!this.panel.hidden);
      else if (e.code === 'KeyO') this.setMode(this.mode === 'orbit' ? 'fly' : 'orbit');
      else if (e.code === 'KeyL') this.root.querySelector<HTMLInputElement>('.ph-letterbox')!.click();
      else if (MOVE_KEYS.has(e.code)) this.keys.add(e.code);
    }, { capture: true });
    addEventListener('keyup', (e) => { this.keys.delete(e.code); }, { capture: true });
    addEventListener('blur', () => { this.keys.clear(); this.pointers.clear(); });
  }

  private bindPointers() {
    const surface = this.surface;
    addEventListener('pointerdown', (e) => {
      if (!this.active || e.target !== surface || !this.sheet.hidden) return;
      e.stopPropagation();
      surface.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.pointers.size === 2) this.twoFinger(true);
    }, { capture: true });
    addEventListener('pointermove', (e) => {
      const p = this.pointers.get(e.pointerId);
      if (!this.active || !p) return;
      e.stopPropagation();
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      p.x = e.clientX;
      p.y = e.clientY;
      if (this.pointers.size >= 2) { this.twoFinger(false); return; }
      if (this.mode === 'orbit') {
        this.azimuth -= dx * DRAG_TURN;
        this.elevation = THREE.MathUtils.clamp(this.elevation + dy * DRAG_TURN, ORBIT_ELEVATION_MIN, ORBIT_ELEVATION_MAX);
      } else this.rig.look(dx * DRAG_TURN * 0.7, dy * DRAG_TURN * 0.7);
    }, { capture: true });
    const release = (e: PointerEvent) => {
      if (!this.pointers.delete(e.pointerId)) return;
      e.stopPropagation();
      if (this.pointers.size === 2) this.twoFinger(true);
    };
    addEventListener('pointerup', release, { capture: true });
    addEventListener('pointercancel', release, { capture: true });
    addEventListener('dblclick', (e) => { if (this.active) e.stopPropagation(); }, { capture: true });
    addEventListener('wheel', (e) => {
      if (!this.active || e.target !== surface) return;
      e.preventDefault();
      e.stopPropagation();
      const notches = THREE.MathUtils.clamp(e.deltaY / 100, -4, 4);
      if (this.mode === 'orbit') this.wantDistance = THREE.MathUtils.clamp(this.wantDistance * WHEEL_ZOOM ** notches, ORBIT_MIN, ORBIT_MAX);
      else {
        this.fov = Math.round(THREE.MathUtils.clamp(this.fov * WHEEL_FOV ** notches, FOV_MIN, FOV_MAX));
        this.refreshControls();
      }
    }, { capture: true, passive: false });
  }

  /** Two fingers: pinch zooms the orbit (or flies ahead); sliding them together moves a flying camera sideways and up. */
  private twoFinger(start: boolean) {
    const [a, b] = this.pointers.values();
    const spread = Math.hypot(a.x - b.x, a.y - b.y);
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    if (!start) {
      const pinch = spread - this.pinch;
      if (this.mode === 'orbit') {
        this.wantDistance = THREE.MathUtils.clamp(this.wantDistance * Math.exp(-pinch * 0.006), ORBIT_MIN, ORBIT_MAX);
        this.distance = this.wantDistance;
      } else {
        this.touchAhead += pinch * PINCH_MOVE;
        this.touchSide -= (mx - this.mid.x) * PAN_MOVE;
        this.touchRise += (my - this.mid.y) * PAN_MOVE;
      }
    }
    this.pinch = spread;
    this.mid.x = mx;
    this.mid.y = my;
  }
}
