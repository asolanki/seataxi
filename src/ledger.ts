/**
 * The money feed: one line per money event, so every dollar (and second) in or out reads at a
 * glance. Each line is a signed amount, a short plain reason, the streak multiplier it was paid
 * at, and a small detail line. Green is money in, red is money out, amber is what SeaTaxi kept,
 * grey is a note, and a struck-through red amount is a bounty that was voided before it paid.
 * The same event again within GROUP_WINDOW merges into its line ("Near miss ×3 +$4.20").
 *
 * `Ledger` is the pure model (headless-testable); `LedgerFeed` draws it into #ledger.
 */

export type Tone = 'in' | 'out' | 'kept' | 'note' | 'void';

export interface MoneyEvent {
  /** Events with the same key (and tone) within GROUP_WINDOW share a line. */
  key: string;
  /** Signed: positive in, negative out. Ignored for notes. */
  amount: number;
  /** Dollars (default) or seconds of shift time. */
  unit?: '$' | 's';
  /** Short and plain: "Drift", "Crash damage", "SeaTaxi's cut". */
  reason: string;
  /** What exactly ("lamp post", "142 m saved"); repeats on a merged line are listed once. */
  detail?: string;
  /** Rate notes that apply to the amount ("insider ×2", "autonomy rate −10%"). */
  notes?: string[];
  /** Streak multiplier the amount was paid at (shown from ×2). */
  streak?: number;
  /** Share the rider adds to the meter, paid at drop-off. */
  tip?: number;
  /** What SeaTaxi sold the footage for (never yours): totalled on the detail line. */
  sold?: number;
  /** Default: in for positive amounts, out for negative. */
  tone?: Tone;
}

export interface LedgerRow {
  id: number;
  key: string;
  tone: Tone;
  unit: '$' | 's';
  amount: number;
  count: number;
  reason: string;
  details: string[];
  notes: string[];
  streakMin: number;
  streakMax: number;
  tip: number;
  sold: number;
  /** Seconds since the line last changed, and how long it stays after that. */
  age: number;
  hold: number;
  /** Changed since the feed last drew it. */
  dirty: boolean;
}

/** Repeats this close together (s) share a line. */
export const GROUP_WINDOW = 2.5;
/** Lines on screen at once; the oldest goes first. */
export const MAX_ROWS = 6;
/** Seconds a line stays after its last change: losses linger longest. */
const HOLD: Record<Tone, number> = { in: 5, out: 8, kept: 6, note: 4.5, void: 7 };
/** Detail entries a merged line lists before "…". */
const MAX_DETAILS = 3;

/** "+$4.20", "−$25.00", "−$6.39", "+18s", "−5s"; "$3.10" for a void (struck through); "" for a note. */
export function formatAmount(amount: number, unit: '$' | 's' = '$', tone: Tone = amount < 0 ? 'out' : 'in'): string {
  if (tone === 'note') return '';
  const abs = Math.abs(amount);
  const sign = tone === 'void' ? '' : amount < 0 || tone === 'kept' ? '−' : '+';
  return unit === 's' ? `${sign}${Math.round(abs)}s` : `${sign}$${abs.toFixed(2)}`;
}

/** What a line shows, as text: amount, reason, repeat count, streak pill, detail line. */
export interface RowView {
  tone: Tone;
  amount: string;
  reason: string;
  count: string;
  streak: string;
  detail: string;
}

export function rowView(row: LedgerRow): RowView {
  const listed = row.details.length > MAX_DETAILS ? [...row.details.slice(-MAX_DETAILS), '…'] : row.details;
  const detail = [
    // The satire first: the line is cut to fit, and this part must survive.
    row.sold >= 0.01 ? `SeaTaxi sold the footage: $${row.sold.toFixed(2)}` : '',
    listed.join(', '),
    ...row.notes,
    row.tip >= 0.01 ? `rider tip +$${row.tip.toFixed(2)} at drop-off` : '',
  ].filter(Boolean).join(' · ');
  const streak = row.streakMax < 2 ? '' : row.streakMin === row.streakMax || row.streakMin < 2
    ? `STREAK ×${row.streakMax}` : `STREAK ×${row.streakMin}–${row.streakMax}`;
  return {
    tone: row.tone,
    amount: formatAmount(row.amount, row.unit, row.tone),
    reason: row.reason,
    count: row.count > 1 ? `×${row.count}` : '',
    streak,
    detail,
  };
}

export class Ledger {
  /** Newest first. */
  readonly rows: LedgerRow[] = [];
  private nextId = 1;

  add(e: MoneyEvent): LedgerRow {
    const tone = e.tone ?? (e.amount < 0 ? 'out' : 'in');
    const unit = e.unit ?? '$';
    const row = this.rows.find((r) => r.key === e.key && r.tone === tone && r.unit === unit && r.age < GROUP_WINDOW);
    if (row) {
      row.amount = Math.round((row.amount + e.amount) * 100) / 100;
      row.count++;
      row.tip += e.tip ?? 0;
      row.sold = Math.round((row.sold + (e.sold ?? 0)) * 100) / 100;
      row.reason = e.reason;
      if (e.detail && !row.details.includes(e.detail)) row.details.push(e.detail);
      for (const n of e.notes ?? []) if (!row.notes.includes(n)) row.notes.push(n);
      if (e.streak) {
        row.streakMin = Math.min(row.streakMin, e.streak);
        row.streakMax = Math.max(row.streakMax, e.streak);
      }
      row.age = 0;
      row.dirty = true;
      // A merged line moves back to the top: it's the latest news.
      this.rows.splice(this.rows.indexOf(row), 1);
      this.rows.unshift(row);
      return row;
    }
    const added: LedgerRow = {
      id: this.nextId++, key: e.key, tone, unit, amount: Math.round(e.amount * 100) / 100, count: 1,
      reason: e.reason, details: e.detail ? [e.detail] : [], notes: [...(e.notes ?? [])],
      streakMin: e.streak ?? 1, streakMax: e.streak ?? 1, tip: e.tip ?? 0, sold: e.sold ?? 0, age: 0, hold: HOLD[tone], dirty: true,
    };
    this.rows.unshift(added);
    if (this.rows.length > MAX_ROWS) this.rows.length = MAX_ROWS;
    return added;
  }

  /** Age every line; drop the expired ones. */
  update(dt: number) {
    for (const row of this.rows) row.age += dt;
    for (let i = this.rows.length - 1; i >= 0; i--) if (this.rows[i].age >= this.rows[i].hold) this.rows.splice(i, 1);
  }

  clear() {
    this.rows.length = 0;
  }
}

/** Seconds a removed line takes to fade out. */
const FADE_MS = 350;

/** Draws a Ledger into an <ol>: one <li> per line, newest on top. */
export class LedgerFeed {
  readonly ledger = new Ledger();
  private readonly items = new Map<number, HTMLLIElement>();

  constructor(readonly root: HTMLElement) {}

  /** The newest money-in line on screen, where a gain's chip starts its flight to the meter. */
  get latestGain(): Element | null {
    const row = this.ledger.rows.find((r) => r.tone === 'in' && r.unit === '$');
    return (row && this.items.get(row.id)) ?? null;
  }

  update(dt: number) {
    this.ledger.update(dt);
    const live = new Set<number>();
    let prev: HTMLLIElement | null = null;
    for (const row of this.ledger.rows) {
      live.add(row.id);
      let li = this.items.get(row.id);
      if (!li) {
        li = document.createElement('li');
        li.innerHTML = '<b></b><span><i></i><em></em></span><mark></mark><small></small>';
        this.items.set(row.id, li);
        li.classList.add('fresh');
      } else if (row.dirty) restart(li, 'bump');
      if (row.dirty) {
        row.dirty = false;
        const v = rowView(row);
        li.dataset.tone = v.tone;
        const [amount, reason, mark, small] = li.children as unknown as HTMLElement[];
        amount.textContent = v.amount;
        (reason.children[0] as HTMLElement).textContent = v.reason;
        (reason.children[1] as HTMLElement).textContent = v.count;
        mark.textContent = v.streak;
        small.textContent = v.detail;
      }
      // Newest first: each line goes right after the previous one (fading lines don't count).
      let at: ChildNode | null = prev ? prev.nextSibling : this.root.firstChild;
      while (at instanceof HTMLElement && at.classList.contains('leaving')) at = at.nextSibling;
      if (at !== li) this.root.insertBefore(li, at);
      prev = li;
    }
    for (const [id, li] of this.items) {
      if (live.has(id)) continue;
      this.items.delete(id);
      li.classList.add('leaving');
      setTimeout(() => li.remove(), FADE_MS);
    }
  }
}

function restart(el: HTMLElement, cls: string) {
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}
