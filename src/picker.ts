/**
 * The neighbourhood picker: the first screen, and the menu's way to move across town. One tile per
 * start (its first frame, captured by scripts/start-shots.ts, and its name on a street blade) and a
 * switch between taking rides and just driving. A tap, or Enter, picks; the arrow keys move; the
 * last pick and mode are remembered. A pick made while the city is still loading keeps the screen
 * up, the picked tile filling with the download, until the game shows that start (`close`).
 *
 * Built by the boot script before the game's code arrives, so it imports nothing heavy.
 */
import { lastStart, rememberStart, STARTS, type Start } from './starts';

export type Mode = 'rides' | 'drive';
export interface Choice { start: Start; mode: Mode }

const MODE_KEY = 'seataxi.mode';

function loadMode(): Mode {
  try { return localStorage.getItem(MODE_KEY) === 'drive' ? 'drive' : 'rides'; } catch { return 'rides'; }
}

class Picker {
  private readonly root = document.createElement('div');
  private readonly tiles: HTMLButtonElement[];
  private readonly modes: HTMLButtonElement[];
  private mode = loadMode();
  /** A pick the game has not taken yet. */
  private pending: Choice | null = null;
  private waiting: ((choice: Choice) => void) | null = null;
  /** The start shown focused, and the one the game loads first while nothing is picked. */
  private focusStart = lastStart();
  /** Opened from the game (Esc goes back to it) rather than at boot. */
  private inGame = false;
  /** Bytes loaded and total, shown on the picked tile while the game gets ready. */
  private loaded = 0;
  private total = 0;

  constructor() {
    this.root.id = 'picker';
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-modal', 'true');
    this.root.setAttribute('aria-label', 'Where to start');
    this.root.innerHTML =
      '<div class="pk-head"><b class="pk-logo">SEATAXI</b><div class="pk-mode" role="radiogroup" aria-label="Mode">' +
      '<button type="button" role="radio" data-mode="rides">Take rides</button><button type="button" role="radio" data-mode="drive">Just drive</button></div></div>' +
      `<div class="pk-grid">${STARTS.map((s) =>
        `<button type="button" class="pk-tile" data-id="${s.id}"><img src="/starts/${s.id}.webp" alt="" width="480" height="300" decoding="async"><span>${s.name}</span><i></i></button>`).join('')}</div>`;
    this.tiles = [...this.root.querySelectorAll<HTMLButtonElement>('.pk-tile')];
    this.modes = [...this.root.querySelectorAll<HTMLButtonElement>('[data-mode]')];
    this.showMode();
    for (const tile of this.tiles) tile.addEventListener('click', () => this.pick(STARTS.find((s) => s.id === tile.dataset.id)!));
    for (const button of this.modes) {
      button.addEventListener('click', () => {
        this.mode = button.dataset.mode as Mode;
        try { localStorage.setItem(MODE_KEY, this.mode); } catch { /* private mode */ }
        this.showMode();
      });
    }
    // Capture phase, like the menu: the picker's keys never reach the car while it is up.
    addEventListener('keydown', (e) => {
      if (!this.open) return;
      if (e.code === 'Escape' && this.inGame && !this.pending) {
        e.preventDefault();
        this.close();
      } else if (/^Arrow/.test(e.code)) {
        e.preventDefault();
        this.step(e.code);
      }
      if (/^(Arrow|Space|Enter|Escape|Tab|Key[WASDREHM])/.test(e.code)) e.stopPropagation();
    }, { capture: true });
    document.body.append(this.root);
    this.focusTile();
    // A link straight to a start (?start=fremont; the bench and drive scripts use it): just drive there.
    const linked = STARTS.find((s) => s.id === new URLSearchParams(location.search).get('start'));
    if (linked) this.pick(linked, 'drive');
  }

  get open(): boolean {
    return this.root.isConnected && !this.root.classList.contains('pk-exit');
  }

  /** The start to load first: the pick if there is one, else the remembered one. */
  get start(): Start {
    return this.pending?.start ?? this.focusStart;
  }

  /** The next pick; one already made and not yet taken resolves at once. */
  next(): Promise<Choice> {
    const pending = this.pending;
    if (pending) return Promise.resolve(pending);
    return new Promise((resolve) => { this.waiting = resolve; });
  }

  /** Show it again over the game (the menu's Neighbourhood item). */
  show() {
    this.inGame = true;
    this.pending = null;
    this.root.classList.remove('pk-exit', 'pk-busy');
    for (const tile of this.tiles) tile.classList.remove('pk-on');
    this.focusTile();
  }

  /** Download progress for the picked tile's bar. */
  progress(loaded: number, total: number) {
    this.loaded = loaded;
    this.total = total;
    this.paintBar();
  }

  /** The game is showing the pick: fade out. */
  close() {
    this.pending = null;
    this.waiting = null;
    this.root.classList.add('pk-exit');
    (document.activeElement as HTMLElement | null)?.blur?.();
  }

  private pick(start: Start, mode = this.mode) {
    if (this.pending) return;
    rememberStart(start);
    this.focusStart = start;
    const choice = { start, mode };
    this.pending = choice;
    performance.mark('seataxi-pick');
    this.root.classList.add('pk-busy');
    for (const tile of this.tiles) tile.classList.toggle('pk-on', tile.dataset.id === start.id);
    this.paintBar();
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.(choice);
  }

  private paintBar() {
    const bar = this.root.querySelector<HTMLElement>('.pk-on i');
    if (!bar) return;
    const known = this.total > 0 && this.loaded < this.total;
    bar.classList.toggle('pk-wait', !known);
    bar.style.width = known ? `${((this.loaded / this.total) * 100).toFixed(1)}%` : '';
  }

  private showMode() {
    for (const button of this.modes) button.setAttribute('aria-checked', String(button.dataset.mode === this.mode));
  }

  private focusTile() {
    this.tiles[STARTS.indexOf(this.focusStart)]?.focus({ preventScroll: true });
  }

  /** Arrow keys: across the row, or a whole row up or down (the grid wraps to the window). */
  private step(code: string) {
    const at = this.tiles.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) { this.focusTile(); return; }
    const cols = this.tiles.filter((t) => t.offsetTop === this.tiles[0].offsetTop).length;
    const move = code === 'ArrowLeft' ? -1 : code === 'ArrowRight' ? 1 : code === 'ArrowUp' ? -cols : cols;
    const to = at + move;
    if (to >= 0 && to < this.tiles.length) this.tiles[to].focus();
  }
}

export const picker = new Picker();
