import * as THREE from 'three';
import type { RideReceipt } from './fares';
import { ClearSight, type SceneryBetween, type SceneryHide } from './clearsight';
import { canShareFile, download, drawWordmark, fileName, loadShareFonts, postToX, shareFile, SITE_LABEL } from './share';
import type { Stunt } from './stunts';

/**
 * The shift, recut: the end-of-shift highlight reel. While a shift runs, `ShiftTape` keeps the
 * taxi's path (30 poses a second, about 1 MB for twenty minutes, allocated once) and notes each
 * highlight as it lands: jumps, near misses, route optimizations, fares. At the end `cutReel` picks
 * the three to five best (the best of each kind first), and `Reel` plays them back in the city:
 * the taxi along its recorded path, a camera per kind (a tripod beside a jump, low behind a near
 * miss, a helicopter over a shortcut, a crane up from a drop-off), slow motion at the peaks,
 * letterbox, a title card and an end card. It draws every frame into its own canvas, which is what
 * you see and what MediaRecorder records: a 10 to 20 second clip (mp4 where the browser records it,
 * else webm) to share like the receipt.
 *
 * Nothing here costs a frame outside a shift and the reel: the tape writes one pose every few frames.
 */

/** Poses a second on the tape, and the longest shift it holds. */
const HZ = 30;
const MAX_SECONDS = 20 * 60;
/** t, x, y, z, qx, qy, qz, qw. */
const CHANNELS = 8;

export type CutKind = 'jump' | 'nearMiss' | 'shortcut' | 'fare' | 'drive';

/** One highlight on the tape: tape seconds of its run-up, its peak and its run-out. */
export interface Cut {
  kind: CutKind;
  /** Comparable within a kind. */
  score: number;
  /** The caption: "Big air · 1.4 s". */
  label: string;
  start: number;
  peak: number;
  end: number;
  /** The side of the road the camera stood on live (a jump's bullet-time swing), if it had one. */
  side?: 1 | -1;
}

/**
 * A highlight as the game reports it once it is over (jumps.ts `Moment`, from JumpFeel's tracker):
 * its score, how long it lasted and how long ago it peaked, ending now.
 */
export interface Moment {
  kind: string;
  score: number;
  duration: number;
  peakAgo: number;
  label: string;
  camera?: { side: 1 | -1; slowMo: boolean };
}

/** The reel's caption tag for each kind. */
const KIND_TAG: Record<CutKind, string> = {
  jump: 'Airtime',
  nearMiss: 'Near miss',
  shortcut: 'Route optimization',
  fare: 'Biggest fare',
  drive: 'On the clock',
};

const money = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`;

export class ShiftTape {
  private data: Float32Array | null = null;
  private count = 0;
  private clock = 0;
  private next = 0;
  private recording = false;
  /** The latest flight: tape seconds it left the ground and landed. */
  private airFrom = -1;
  private airTo = -1;
  private wasAir = false;
  /** Jumps arrive as graded moments (`moment`); the airtime bounty then only pays. */
  private gradedJumps = false;
  readonly cuts: Cut[] = [];

  /** Seconds on the tape. */
  get duration(): number {
    return this.count ? this.data![(this.count - 1) * CHANNELS] : 0;
  }

  start(): void {
    this.data ??= new Float32Array(MAX_SECONDS * HZ * CHANNELS);
    this.count = 0;
    this.clock = 0;
    this.next = 0;
    this.airFrom = this.airTo = -1;
    this.wasAir = false;
    this.cuts.length = 0;
    this.gradedJumps = false;
    this.recording = true;
  }

  stop(): void {
    this.recording = false;
  }

  /** Once a frame: simulated seconds since the last frame, the taxi's pose, and whether it flies. */
  push(dt: number, pos: THREE.Vector3, quat: THREE.Quaternion, airborne: boolean): void {
    if (!this.recording || dt <= 0) return;
    this.clock += dt;
    if (airborne !== this.wasAir) {
      if (airborne) this.airFrom = this.clock;
      else this.airTo = this.clock;
      this.wasAir = airborne;
    }
    const data = this.data!;
    if (this.clock < this.next || (this.count + 1) * CHANNELS > data.length) return;
    this.next = this.clock + 1 / HZ;
    const i = this.count++ * CHANNELS;
    data[i] = this.clock;
    data[i + 1] = pos.x; data[i + 2] = pos.y; data[i + 3] = pos.z;
    data[i + 4] = quat.x; data[i + 5] = quat.y; data[i + 6] = quat.z; data[i + 7] = quat.w;
  }

  /** A graded highlight just reported (a jump: at its landing). */
  moment(m: Moment): void {
    if (!this.recording || m.kind !== 'jump') return;
    this.gradedJumps = true;
    const now = this.clock;
    this.cuts.push({ kind: 'jump', score: m.score, label: m.label, start: now - m.duration - 0.9, peak: now - m.peakAgo, end: now + 0.6, side: m.camera?.side });
  }

  /** A training-data clip just banked: jumps and near misses are highlights, and so are route optimizations. */
  stunt(s: Stunt): void {
    if (!this.recording) return;
    const now = this.clock;
    if (s.kind === 'air' && !this.gradedJumps && this.airTo > this.airFrom && now - this.airTo < 2) {
      const hang = this.airTo - this.airFrom;
      this.cuts.push({ kind: 'jump', score: s.base, label: `${hang >= 1.8 ? 'Huge air' : hang >= 1 ? 'Big air' : 'Air'} · ${hang.toFixed(1)} s`, start: this.airFrom - 0.9, peak: this.apex(this.airFrom, this.airTo), end: this.airTo + 0.8 });
    } else if (s.kind === 'graze' || s.kind === 'shave') {
      this.cuts.push({ kind: 'nearMiss', score: s.base, label: s.kind === 'graze' && s.detail ? `${s.detail}` : s.label, start: now - 1.8, peak: now - (s.kind === 'shave' ? 0.5 : 0.05), end: now + 0.7 });
    } else if (s.kind === 'shortcut') {
      this.cuts.push({ kind: 'shortcut', score: s.base, label: s.detail ?? s.label, start: now - 3.6, peak: now - 1.2, end: now + 0.5 });
    }
  }

  /** A rider was delivered. */
  fare(r: RideReceipt): void {
    if (!this.recording) return;
    const now = this.clock;
    this.cuts.push({ kind: 'fare', score: r.fare + r.tips, label: `${money(r.fare + r.tips)} · ${r.from} to ${r.place}`, start: now - 3, peak: now - 0.4, end: now + 0.9 });
  }

  /** The taxi's pose at tape second `t` (clamped to the tape), between the two poses around it. */
  pose(t: number, pos: THREE.Vector3, quat?: THREE.Quaternion): void {
    const d = this.data!;
    const n = this.count;
    let lo = 0, hi = n - 1;
    if (t <= d[0]) hi = 0;
    else if (t >= d[hi * CHANNELS]) lo = hi;
    else {
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (d[mid * CHANNELS] <= t) lo = mid;
        else hi = mid;
      }
    }
    const a = lo * CHANNELS, b = hi * CHANNELS;
    const f = hi === lo ? 0 : (t - d[a]) / (d[b] - d[a]);
    pos.set(d[a + 1] + (d[b + 1] - d[a + 1]) * f, d[a + 2] + (d[b + 2] - d[a + 2]) * f, d[a + 3] + (d[b + 3] - d[a + 3]) * f);
    if (quat) {
      _qa.set(d[a + 4], d[a + 5], d[a + 6], d[a + 7]);
      _qb.set(d[b + 4], d[b + 5], d[b + 6], d[b + 7]);
      quat.slerpQuaternions(_qa, _qb, f);
    }
  }

  /** The tape second of the highest pose between `from` and `to`. */
  private apex(from: number, to: number): number {
    const d = this.data!;
    let best = (from + to) / 2, top = -Infinity;
    for (let i = this.count - 1; i >= 0 && d[i * CHANNELS] >= from; i--) {
      if (d[i * CHANNELS] > to) continue;
      if (d[i * CHANNELS + 2] > top) { top = d[i * CHANNELS + 2]; best = d[i * CHANNELS]; }
    }
    return best;
  }

  /** The `seconds` of the tape with the most ground covered: the fallback when nothing stood out. */
  fastest(seconds: number): Cut | null {
    const d = this.data;
    const span = Math.round(seconds * HZ);
    if (!d || this.count <= span + 2) return null;
    let best = -1, bestAt = 0;
    for (let i = 0; i + span < this.count; i += 3) {
      const a = i * CHANNELS, b = (i + span) * CHANNELS;
      const far = Math.hypot(d[b + 1] - d[a + 1], d[b + 3] - d[a + 3]);
      if (far > best) { best = far; bestAt = d[a]; }
    }
    return { kind: 'drive', score: best, label: 'Driving like a person', start: bestAt, peak: bestAt + seconds / 2, end: bestAt + seconds };
  }
}

const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();

/** Slow motion at a jump's apex and a near miss: the speed there, and how far either side it eases back. */
const SLOW = 0.35;
const SLOW_HOLD = 0.2;
const SLOW_EASE = 0.7;
/** At most this many cuts, and this many seconds of them on screen (slow motion included). */
const MAX_CUTS = 5;
const MAX_PLAY = 15;
/** Title and end cards (s), and the dip to black between cuts. */
const TITLE = 2;
const END = 2.6;
const DIP = 0.18;
const KIND_ORDER: CutKind[] = ['jump', 'nearMiss', 'shortcut', 'fare'];

/** Seconds a cut takes on screen at its playback speed. */
function playLength(c: Cut): number {
  if (c.kind !== 'jump' && c.kind !== 'nearMiss') return c.end - c.start;
  let t = c.start, total = 0;
  while (t < c.end) {
    const dt = 1 / 60;
    t += dt * speedAt(c, t);
    total += dt;
  }
  return total;
}

function speedAt(c: Cut, t: number): number {
  if (c.kind !== 'jump' && c.kind !== 'nearMiss') return 1;
  const k = 1 - THREE.MathUtils.smoothstep(Math.abs(t - c.peak), SLOW_HOLD, SLOW_EASE);
  return THREE.MathUtils.lerp(1, SLOW, k);
}

/**
 * The reel's cuts in shift order. The best of each kind always plays (a jump, a near miss, a route
 * optimization, a fare, whichever the shift had), trimmed toward their peaks when together they run
 * past MAX_PLAY seconds on screen; then the next best of any kind (by its score against its kind's
 * best) while there is room, none overlapping. A shift with nothing to show gets its fastest
 * stretch; a tape too short for that gets nothing.
 */
export function cutReel(tape: ShiftTape): Cut[] {
  const end = tape.duration;
  const usable = tape.cuts
    .map((c) => ({ ...c, start: Math.max(0, c.start), end: Math.min(end, c.end) }))
    .filter((c) => c.end - c.start > 1.2 && c.peak > c.start && c.peak < c.end)
    .sort((a, b) => b.score - a.score);
  const overlaps = (c: Cut, chosen: Cut[]) => chosen.some((o) => c.start < o.end + 0.5 && o.start < c.end + 0.5);
  const firsts: Cut[] = [];
  for (const kind of KIND_ORDER) {
    const first = usable.find((c) => c.kind === kind && !overlaps(c, firsts));
    if (first) firsts.push(first);
  }
  let chosen = firsts;
  let play = chosen.reduce((sum, c) => sum + playLength(c), 0);
  if (play > MAX_PLAY) {
    const f = MAX_PLAY / play;
    chosen = chosen.map((c) => ({ ...c, start: c.peak - (c.peak - c.start) * f, end: c.peak + (c.end - c.peak) * f }));
    play = chosen.reduce((sum, c) => sum + playLength(c), 0);
  }
  const best = new Map<CutKind, number>(chosen.map((c) => [c.kind, c.score]));
  const extras = usable.filter((c) => !firsts.includes(c)).sort((a, b) => b.score / (best.get(b.kind) || 1) - a.score / (best.get(a.kind) || 1));
  for (const c of extras) {
    if (chosen.length >= MAX_CUTS) break;
    const length = playLength(c);
    if (overlaps(c, chosen) || play + length > MAX_PLAY) continue;
    chosen.push(c);
    play += length;
  }
  if (!chosen.length) {
    const drive = tape.fastest(6);
    if (drive) chosen.push(drive);
  }
  return chosen.sort((a, b) => a.start - b.start);
}

export interface ReelHost {
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: THREE.WebGLRenderer;
  /** Its in-world guides (route chevrons, beacons, gates: `userData.guide`) stay out of the reel. */
  readonly scene: THREE.Scene;
  /** The taxi's mesh: the reel moves it along the tape (its body stays where it is). */
  readonly taxi: THREE.Object3D;
  /** Turn the taxi's wheels by a distance rolled. */
  roll(distance: number): void;
  /** Free distance from `from` along the unit `dir` before a wall or the ground, up to `max` (m). */
  reach(from: THREE.Vector3, dir: THREE.Vector3, max: number): number;
  groundAt(x: number, z: number): number;
  /** True once the city is streamed in around (x, z). */
  ready(x: number, z: number): boolean;
  /** Trees, lamps and street kits between a reel camera and the taxi are hidden (photo mode's ClearSight). */
  between: SceneryBetween;
  hideScenery: SceneryHide;
  /** The reel took the screen (true) or gave it back. */
  cover(on: boolean): void;
}

/** What the cards say: the shift's day, where, and the take-home. */
export interface ReelTitle {
  day: string;
  place: string;
  takeHome: number;
}

const OUT_LANDSCAPE = { width: 1280, height: 720, frame: 2.39 };
const OUT_PORTRAIT = { width: 720, height: 1280, frame: 0.8 };
/** The longest a cut waits for its streets to stream in (s) before it plays anyway. */
const WAIT_MAX = 8;
const MIME_TYPES = ['video/mp4;codecs=avc1.42E01E', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
const SHARE_TEXT = 'My SeaTaxi shift, recut. The taxi is sold as self-driving.';
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)');

const STYLE = `
  body.reel > :not(#reel, canvas) { display: none !important; }
  #reel { position: fixed; inset: 0; z-index: 950; background: #000; color: #eceae4; font: 600 14px/1.3 var(--sign-font); }
  #reel[hidden], #reel [hidden] { display: none !important; }
  #reel .rl-screen { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
  #reel .rl-skip { position: absolute; top: calc(12px + env(safe-area-inset-top)); right: calc(12px + env(safe-area-inset-right)); zoom: var(--ui);
    padding: 7px 11px 5px; background: #0b0b0dcc; border: 2px solid #38383d; border-radius: 8px; color: #eceae4; font: 800 12px/1 var(--sign-font); cursor: pointer; }
  #reel .rl-sheet {
    position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); zoom: var(--ui);
    width: min(420px, calc((100vw - 24px) / var(--ui))); max-height: calc((100dvh - 24px) / var(--ui)); overflow-y: auto;
    box-sizing: border-box; padding: 14px; border-radius: 14px; display: flex; flex-direction: column; gap: 10px;
    background: linear-gradient(#232327, #0e0e11); box-shadow: 0 8px 0 #000b, inset 0 0 0 2px #38383d;
  }
  #reel .rl-sheet h3 { margin: 0; font: 900 15px/1 var(--led-font); color: var(--amber); letter-spacing: 0.1em; text-transform: uppercase; text-shadow: 0 0 8px #ff8a00; }
  #reel .rl-sheet video { display: block; width: 100%; max-height: 46dvh; border-radius: 6px; background: #000; box-shadow: 0 0 0 2px #000; }
  #reel .rl-sheet p { margin: 0; font: 500 11px/1.45 var(--mono-font); color: #c9c5ba; }
  #reel .rl-actions { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
  #reel .rl-actions button, #reel .rl-done { min-height: 40px; padding: 6px 8px; border: 3px solid #0b0b0d; border-radius: 8px; cursor: pointer;
    font: italic 900 12.5px/1.05 var(--arcade-font); text-transform: uppercase; color: #efece3; background: #232327; box-shadow: 0 4px 0 #0b0b0d; }
  #reel .rl-actions .rl-go { grid-column: 1 / -1; color: #14130f; background: #ffe400; font-size: 15px; }
  #reel .rl-done { background: transparent; box-shadow: none; border-color: #38383d; font-size: 11px; }
  #reel button:focus-visible { outline: 3px solid var(--amber); outline-offset: 2px; }
`;

const MARKUP = `
  <canvas class="rl-screen"></canvas>
  <button class="rl-skip" type="button">Skip</button>
  <section class="rl-sheet" role="dialog" aria-label="Your shift, recut" hidden>
    <h3>Your shift, recut</h3>
    <video muted loop playsinline autoplay></video>
    <p class="rl-say"></p>
    <div class="rl-actions">
      <button class="rl-go" type="button">Share…</button>
      <button class="rl-x" type="button">Save + post on X</button>
      <button class="rl-save" type="button">Save video</button>
      <button class="rl-again" type="button">Watch again</button>
    </div>
    <button class="rl-done" type="button">Back to the statement</button>
  </section>`;

type Phase = 'title' | 'wait' | 'clip' | 'end' | 'done';

export class Reel {
  active = false;
  /** Seconds the city around the replay moves this frame: slowed with the reel, still on the cards. */
  lifeDt = 0;

  private tape: ShiftTape | null = null;
  private cuts: Cut[] = [];
  private title: ReelTitle = { day: '', place: '', takeHome: 0 };
  private phase: Phase = 'done';
  private index = 0;
  /** Seconds into the current phase, and the tape second the current cut is at. */
  private phaseTime = 0;
  private t = 0;
  private side: 1 | -1 = 1;
  /** How far the cameras stand off, as a share of a landscape frame's distances. */
  private far = 1;
  private frame = OUT_LANDSCAPE;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private clip: { file: File; url: string } | null = null;

  private readonly pos = new THREE.Vector3();
  private readonly ahead = new THREE.Vector3();
  private readonly behind = new THREE.Vector3();
  private readonly fwd = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly want = new THREE.Vector3();
  private readonly look = new THREE.Vector3();
  private readonly tripod = new THREE.Vector3();
  private readonly lastPos = new THREE.Vector3();
  private readonly dir = new THREE.Vector3();
  private savedFov = 62;
  private readonly hiddenGuides: THREE.Object3D[] = [];
  private readonly clear: ClearSight;

  private readonly root: HTMLDivElement;
  private readonly screen: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly sheet: HTMLElement;
  private readonly video: HTMLVideoElement;
  private readonly say: HTMLElement;
  private readonly go: HTMLButtonElement;

  constructor(private readonly host: ReelHost) {
    this.clear = new ClearSight(host.between, host.hideScenery);
    const style = document.createElement('style');
    style.textContent = STYLE;
    document.head.append(style);
    this.root = document.createElement('div');
    this.root.id = 'reel';
    this.root.hidden = true;
    this.root.innerHTML = MARKUP;
    document.body.append(this.root);
    const q = <T extends Element = HTMLElement>(s: string) => this.root.querySelector<T>(s)!;
    this.screen = q<HTMLCanvasElement>('.rl-screen');
    this.ctx = this.screen.getContext('2d')!;
    this.sheet = q('.rl-sheet');
    this.video = q<HTMLVideoElement>('video');
    this.say = q('.rl-say');
    this.go = q<HTMLButtonElement>('.rl-go');
    q('.rl-skip').addEventListener('click', () => this.close());
    q('.rl-done').addEventListener('click', () => this.close());
    q('.rl-again').addEventListener('click', () => { if (this.tape) this.play(this.tape, this.title); });
    this.go.addEventListener('click', () => { if (this.clip) void shareFile(this.clip.file, SHARE_TEXT); });
    q('.rl-save').addEventListener('click', () => { if (this.clip) download(this.clip.file, this.clip.file.name); });
    q('.rl-x').addEventListener('click', () => {
      if (!this.clip) return;
      download(this.clip.file, this.clip.file.name);
      postToX(SHARE_TEXT);
    });
    addEventListener('keydown', (e) => {
      if (!this.active && this.root.hidden) return;
      // Keep every key from the game underneath; Escape leaves.
      e.stopPropagation();
      if (e.code === 'Escape') { e.preventDefault(); this.close(); }
    }, { capture: true });
  }

  /** The reel or its sheet is on screen. */
  get open(): boolean {
    return !this.root.hidden;
  }

  /** Cut the tape and play it, recording as it plays. */
  play(tape: ShiftTape, title: ReelTitle): void {
    this.cuts = cutReel(tape);
    if (!this.cuts.length) return;
    this.tape = tape;
    this.title = title;
    this.frame = innerWidth >= innerHeight ? OUT_LANDSCAPE : OUT_PORTRAIT;
    this.screen.width = this.frame.width;
    this.screen.height = this.frame.height;
    this.sheet.hidden = true;
    this.video.removeAttribute('src');
    this.root.hidden = false;
    this.root.querySelector<HTMLElement>('.rl-skip')!.hidden = false;
    document.body.classList.add('reel');
    if (!this.active) {
      this.savedFov = this.host.camera.fov;
      for (const o of this.host.scene.children) {
        if (o.userData.guide && o.visible) { o.visible = false; this.hiddenGuides.push(o); }
      }
    }
    this.active = true;
    this.host.cover(true);
    this.index = 0;
    this.begin('title');
    // The first cut's streets start streaming under the title card.
    this.placeTaxi(this.cuts[0].start);
    void loadShareFonts();
    this.startRecording();
  }

  /** Real frame time: advance the reel, put the taxi on its tape pose and aim the camera. */
  update(dt: number): void {
    if (!this.active) return;
    this.phaseTime += dt;
    this.lifeDt = 0;
    const cut = this.cuts[this.index];
    switch (this.phase) {
      case 'title':
        if (this.phaseTime >= TITLE) this.begin('wait');
        break;
      case 'wait':
        this.placeTaxi(cut.start);
        if (this.host.ready(this.pos.x, this.pos.z) || this.phaseTime > WAIT_MAX) this.startCut();
        else if (this.recorder?.state === 'recording') this.recorder.pause();
        break;
      case 'clip': {
        const speed = speedAt(cut, this.t);
        this.t += dt * speed;
        this.lifeDt = dt * speed;
        if (this.t >= cut.end) {
          this.index++;
          if (this.index < this.cuts.length) this.begin('wait');
          else this.begin('end');
          break;
        }
        this.placeTaxi(this.t);
        this.aim(cut, dt);
        break;
      }
      case 'end':
        if (this.phaseTime >= END) this.finish();
        break;
      case 'done':
        break;
    }
  }

  /** After the frame is drawn: composite it, the frame and the cards into the reel's own canvas. */
  afterRender(): void {
    if (!this.active) return;
    const { ctx } = this;
    const { width: W, height: H, frame } = this.frame;
    const bar = Math.round((H - W / frame) / 2);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);
    if (this.phase === 'clip' || this.phase === 'end') {
      const src = this.host.renderer.domElement;
      const aspect = W / (H - 2 * bar);
      let sw = src.width, sh = src.height;
      if (sw / sh > aspect) sw = sh * aspect;
      else sh = sw / aspect;
      ctx.drawImage(src, (src.width - sw) / 2, (src.height - sh) / 2, sw, sh, 0, bar, W, H - 2 * bar);
    }
    if (this.phase === 'title') this.drawTitle(W, H);
    else if (this.phase === 'clip') this.drawCaption(W, H, bar);
    else if (this.phase === 'end') this.drawEnd(W, H);
    // A quick dip to black into and out of each cut.
    if (this.phase === 'clip' && !REDUCED.matches) {
      const cut = this.cuts[this.index];
      const into = this.phaseTime, out = (cut.end - this.t) / speedAt(cut, this.t);
      const dip = 1 - Math.min(1, Math.min(into, out) / DIP);
      if (dip > 0) {
        ctx.fillStyle = `rgba(0, 0, 0, ${dip.toFixed(3)})`;
        ctx.fillRect(0, 0, W, H);
      }
    }
  }

  /** Leave the reel (Skip, Escape, Back): the statement comes back; an unfinished recording is dropped. */
  close(): void {
    if (this.root.hidden) return;
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.onstop = null;
      this.recorder.stop();
    }
    this.recorder = null;
    this.stopPlayback();
    this.video.pause();
    this.root.hidden = true;
    this.host.cover(false);
  }

  private stopPlayback() {
    if (!this.active) return;
    this.active = false;
    this.phase = 'done';
    this.lifeDt = 0;
    document.body.classList.remove('reel');
    for (const o of this.hiddenGuides) o.visible = true;
    this.clear.restore();
    this.hiddenGuides.length = 0;
    const { camera } = this.host;
    camera.fov = this.savedFov;
    camera.updateProjectionMatrix();
  }

  private begin(phase: Phase) {
    this.phase = phase;
    this.phaseTime = 0;
  }

  private startCut() {
    const cut = this.cuts[this.index];
    this.t = cut.start;
    this.begin('clip');
    if (this.recorder?.state === 'paused') this.recorder.resume();
    // The shot is set up from the peak: where it happens and which way the taxi is going.
    this.tape!.pose(cut.peak, this.pos);
    this.heading(cut.peak);
    // The side of the road with more room for a camera.
    this.dir.copy(this.right);
    const roomRight = this.host.reach(this.look.copy(this.pos).setY(this.pos.y + 1.5), this.dir, 14);
    this.dir.negate();
    const roomLeft = this.host.reach(this.look, this.dir, 14);
    this.side = cut.side ?? (roomRight >= roomLeft ? 1 : -1);
    const { camera } = this.host;
    const tall = this.frame === OUT_PORTRAIT;
    // A tall frame is narrow: wider lenses, and the cameras stand further off.
    this.far = tall ? 1.3 : 1;
    const lens = (cut.kind === 'jump' ? 40 : cut.kind === 'shortcut' ? 50 : cut.kind === 'fare' ? 45 : 55) + (tall ? 18 : 0);
    camera.fov = this.canvasFov(lens);
    camera.updateProjectionMatrix();
    if (cut.kind === 'jump') {
      // A tripod beside the apex, a little back along the way it came.
      this.tripod.copy(this.pos).addScaledVector(this.right, this.side * 12 * this.far).addScaledVector(this.fwd, -4 * this.far);
      this.tripod.y = Math.max(this.tripod.y - 1, this.host.groundAt(this.tripod.x, this.tripod.z) + 1.2);
      camera.position.copy(this.tripod);
    } else {
      this.placeTaxi(cut.start);
      this.heading(cut.start);
      this.shot(cut, cut.start);
      camera.position.copy(this.want);
    }
    this.lastPos.copy(this.host.taxi.position);
  }

  /** The camera for `cut` at tape second `t`, eased toward its mark. */
  private aim(cut: Cut, dt: number) {
    const { camera } = this.host;
    this.heading(this.t);
    if (cut.kind === 'jump') camera.position.copy(this.tripod);
    else {
      this.shot(cut, this.t);
      camera.position.lerp(this.want, 1 - Math.exp(-dt * (cut.kind === 'nearMiss' ? 9 : 4)));
    }
    this.look.copy(this.host.taxi.position);
    this.look.y += 0.8;
    if (cut.kind !== 'jump') this.look.addScaledVector(this.fwd, cut.kind === 'shortcut' ? 5 : 2.5);
    // A wall between the taxi and the lens pulls the lens in, as the chase camera does.
    this.dir.subVectors(camera.position, this.look);
    const length = this.dir.length();
    if (length > 0.01) {
      this.dir.divideScalar(length);
      const clear = this.host.reach(this.look, this.dir, length + 0.4);
      if (clear < length + 0.4) camera.position.copy(this.look).addScaledVector(this.dir, Math.max(0.6, clear - 0.45));
    }
    camera.up.set(0, 1, 0);
    camera.lookAt(this.look);
    this.dir.copy(this.host.taxi.position);
    this.dir.y += 0.8;
    this.clear.update(camera.position, this.dir, this.host.taxi.quaternion);
  }

  /** Where the camera wants to be for `cut` at tape second `t` (into `want`). */
  private shot(cut: Cut, t: number) {
    const p = this.host.taxi.position;
    const w = this.want;
    if (cut.kind === 'nearMiss' || cut.kind === 'drive') {
      // Low behind, off to the roomier side.
      w.copy(p).addScaledVector(this.fwd, -6.5 * this.far).addScaledVector(this.right, this.side * 1.8);
      w.y = p.y + 1.1;
    } else if (cut.kind === 'shortcut') {
      w.copy(p).addScaledVector(this.fwd, -13 * this.far);
      w.y = p.y + 15;
    } else {
      // The drop-off: a crane rising and pulling back from the kerb.
      const u = THREE.MathUtils.clamp((t - cut.start) / (cut.end - cut.start), 0, 1);
      w.copy(p).addScaledVector(this.right, this.side * (4 + 7 * u) * this.far).addScaledVector(this.fwd, -(2 + 5 * u) * this.far);
      w.y = p.y + 1.3 + 8 * u;
    }
    w.y = Math.max(w.y, this.host.groundAt(w.x, w.z) + 0.6);
  }

  /**
   * The game camera's field of view that gives the reel's frame `lens` degrees top to bottom: the
   * frame is the middle of the canvas cut to the reel's shape, so a canvas taller than the frame
   * needs a wider lens than the frame shows.
   */
  private canvasFov(lens: number): number {
    const { width: W, height: H, frame } = this.frame;
    const aspect = W / (H - 2 * Math.round((H - W / frame) / 2));
    const canvas = this.host.renderer.domElement;
    const share = Math.min(1, canvas.width / aspect / canvas.height);
    return THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(lens) / 2) / share));
  }

  /** The taxi's way along the road at tape second `t` (into fwd and right), from its path. */
  private heading(t: number) {
    const tape = this.tape!;
    tape.pose(t + 0.12, this.ahead);
    tape.pose(t - 0.12, this.behind);
    this.fwd.subVectors(this.ahead, this.behind).setY(0);
    if (this.fwd.lengthSq() < 1e-4) this.fwd.set(0, 0, 1).applyQuaternion(this.host.taxi.quaternion).setY(0);
    this.fwd.normalize();
    this.right.set(-this.fwd.z, 0, this.fwd.x);
  }

  /** The taxi on its tape pose at `t`, its wheels turning by the distance since the last frame. */
  private placeTaxi(t: number) {
    const taxi = this.host.taxi;
    this.tape!.pose(t, this.pos, taxi.quaternion);
    if (this.phase === 'clip') this.host.roll(this.lastPos.distanceTo(this.pos));
    taxi.position.copy(this.pos);
    this.lastPos.copy(this.pos);
  }

  private drawTitle(W: number, H: number) {
    const { ctx } = this;
    const a = REDUCED.matches ? 1 : Math.min(1, this.phaseTime / 0.4, (TITLE - this.phaseTime) / 0.3);
    ctx.save();
    ctx.globalAlpha = Math.max(0, a);
    const s = Math.min(W, H);
    drawWordmark(ctx, W / 2, H / 2 - s * 0.12, Math.round(s * 0.1), 'center');
    ctx.textAlign = 'center';
    ctx.fillStyle = '#fff';
    ctx.font = `900 ${Math.round(s * 0.085)}px Overpass, sans-serif`;
    ctx.fillText('Your shift, recut', W / 2, H / 2 + s * 0.04);
    ctx.font = `500 ${Math.round(s * 0.032)}px 'IBM Plex Mono', monospace`;
    ctx.fillStyle = '#9a958a';
    ctx.fillText(`${this.title.day} · ${this.title.place}`, W / 2, H / 2 + s * 0.12);
    ctx.restore();
  }

  private drawCaption(W: number, H: number, bar: number) {
    const { ctx } = this;
    const cut = this.cuts[this.index];
    const s = Math.min(W, H);
    const pad = Math.round(s * 0.05);
    const base = H - bar + Math.min(bar, s * 0.16) * 0.42;
    ctx.save();
    ctx.textAlign = 'left';
    ctx.font = `900 ${Math.round(s * 0.03)}px Doto, monospace`;
    ctx.fillStyle = '#ffb000';
    ctx.shadowColor = 'rgba(255, 138, 0, 0.6)';
    ctx.shadowBlur = 8;
    ctx.fillText(KIND_TAG[cut.kind].toUpperCase(), pad, base - s * 0.035);
    ctx.shadowBlur = 0;
    ctx.font = `800 ${Math.round(s * 0.042)}px Overpass, sans-serif`;
    ctx.fillStyle = '#fff';
    ctx.fillText(cut.label, pad, base + s * 0.02, W - pad * 2 - s * 0.25);
    ctx.textAlign = 'right';
    ctx.font = `900 ${Math.round(s * 0.026)}px Doto, monospace`;
    ctx.fillStyle = '#9a958a';
    ctx.fillText(`${this.index + 1} / ${this.cuts.length}`, W - pad, Math.max(bar * 0.62, s * 0.06));
    ctx.restore();
    drawWordmark(ctx, W - pad, base + s * 0.02, Math.round(s * 0.036), 'right');
  }

  private drawEnd(W: number, H: number) {
    const { ctx } = this;
    const a = REDUCED.matches ? 1 : Math.min(1, this.phaseTime / 0.5);
    ctx.save();
    ctx.fillStyle = `rgba(6, 6, 8, ${(0.78 * a).toFixed(3)})`;
    ctx.fillRect(0, 0, W, H);
    ctx.globalAlpha = a;
    const s = Math.min(W, H);
    drawWordmark(ctx, W / 2, H / 2 - s * 0.13, Math.round(s * 0.09), 'center');
    ctx.textAlign = 'center';
    ctx.fillStyle = this.title.takeHome < 0 ? '#ff2d2d' : '#43ff7a';
    ctx.shadowColor = this.title.takeHome < 0 ? 'rgba(255, 45, 45, 0.5)' : 'rgba(67, 255, 122, 0.45)';
    ctx.shadowBlur = 14;
    ctx.font = `${Math.round(s * 0.1)}px DSEG7, monospace`;
    ctx.fillText(Math.abs(this.title.takeHome).toFixed(2), W / 2, H / 2 + s * 0.04);
    ctx.shadowBlur = 0;
    ctx.font = `800 ${Math.round(s * 0.034)}px Overpass, sans-serif`;
    ctx.fillStyle = '#c9c5ba';
    ctx.fillText(this.title.takeHome < 0 ? 'paid to work' : 'take-home', W / 2, H / 2 + s * 0.1);
    ctx.fillStyle = '#ffb000';
    ctx.fillText(SITE_LABEL, W / 2, H / 2 + s * 0.19);
    ctx.restore();
  }

  private startRecording() {
    this.chunks = [];
    this.recorder = null;
    const mime = typeof MediaRecorder === 'undefined' ? undefined : MIME_TYPES.find((m) => MediaRecorder.isTypeSupported(m));
    if (!mime || !this.screen.captureStream) return;
    const recorder = new MediaRecorder(this.screen.captureStream(30), { mimeType: mime, videoBitsPerSecond: 6_000_000 });
    recorder.ondataavailable = (e) => { if (e.data.size) this.chunks.push(e.data); };
    recorder.onstop = () => this.developed(mime);
    recorder.start(1000);
    this.recorder = recorder;
  }

  private finish() {
    this.stopPlayback();
    this.root.querySelector<HTMLElement>('.rl-skip')!.hidden = true;
    if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
    else this.openSheet();
  }

  private developed(mime: string) {
    const type = mime.split(';')[0];
    const blob = new Blob(this.chunks, { type });
    this.chunks = [];
    if (this.clip) URL.revokeObjectURL(this.clip.url);
    this.clip = { file: new File([blob], fileName('recut', type === 'video/mp4' ? 'mp4' : 'webm'), { type }), url: URL.createObjectURL(blob) };
    this.openSheet();
  }

  private openSheet() {
    this.sheet.hidden = false;
    const ready = !!this.clip;
    if (this.clip) {
      this.video.src = this.clip.url;
      void this.video.play().catch(() => {});
    }
    this.say.textContent = ready ? `“${SHARE_TEXT}”` : 'This browser cannot record the reel; it plays only.';
    this.go.hidden = !ready || !canShareFile(this.clip!.file);
    for (const b of this.sheet.querySelectorAll<HTMLButtonElement>('.rl-x, .rl-save')) b.hidden = !ready;
    (this.go.hidden ? this.sheet.querySelector<HTMLButtonElement>('.rl-again')! : this.go).focus({ preventScroll: true });
  }
}
