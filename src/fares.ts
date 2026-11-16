import type { CarTelemetry, Jolts } from './car';
import { Router, type Place } from './routing';

const SHIFT_SECONDS = 180;
export const STOP_RADIUS = 10;
const STOP_SPEED = 4.5; // m/s (~10 mph): a rolling stop counts
const STOP_DWELL = 0.5;
const RIDERS = ['Alex', 'Morgan', 'Sam', 'Casey', 'Robin', 'Jamie'];
type Phase = 'idle' | 'pickup' | 'dropoff' | 'ended';
type Event = 'start' | 'pickup' | 'dropoff' | 'warning' | 'gameover';

/** Pure shift state; only the caller advances time, so map/background pauses are exact. */
export class FareGame {
  phase: Phase = 'idle';
  timeLeft = SHIFT_SECONDS;
  earnings = 0;
  completed = 0;
  comfort = 100;
  target: Place | null = null;
  rider = '';
  message = 'Free drive, or start a three-minute shift.';
  lastReceipt = '';
  route: number[] = [];
  onEvent?: (kind: Event) => void;
  private dwell = 0;
  /** Taxi is inside the stop ring (any speed). */
  inZone = false;
  /** 0..1 progress of the current stop. */
  get stopProgress() { return Math.min(1, this.dwell / STOP_DWELL); }
  private routeTimer = 0;
  private from = -1;
  private rideTime = 0;
  private rideDistance = 0;
  private chatCooldown = 0;
  private warned = false;
  private lastPlace: Place | null = null;

  constructor(private readonly router: Router, private readonly places: Place[], private readonly random = Math.random) {}

  start(x: number, z: number) {
    this.timeLeft = SHIFT_SECONDS; this.earnings = this.completed = 0; this.comfort = 100;
    this.lastReceipt = ''; this.lastPlace = null; this.warned = false; this.chatCooldown = 0;
    this.dispatch(x, z);
    if (this.phase !== 'ended') this.onEvent?.('start');
  }

  private dispatch(x: number, z: number) {
    const from = this.router.nearest(x, z);
    const choices = this.places.filter((p) => p !== this.lastPlace).map((place) => {
      const path = this.router.route(from, place.node);
      return { place, path, distance: path.length ? this.router.distance(path) : Infinity };
    }).filter((c) => Number.isFinite(c.distance)).sort((a, b) => a.distance - b.distance);
    const next = choices[0];
    if (!next) { this.end('No reachable pickup from here. Return to a city street and restart.'); return; }
    this.phase = 'pickup'; this.target = next.place; this.route = next.path; this.from = from;
    this.routeTimer = this.dwell = 0;
    this.rider = RIDERS[Math.floor(this.random() * RIDERS.length) % RIDERS.length];
    this.message = `${this.rider} is waiting at ${next.place.name}. Stop in the gold ring.`;
  }

  private pickup() {
    const pickup = this.target!;
    const candidates = this.places.filter((p) => p.node !== pickup.node).map((place) => {
      const path = this.router.route(pickup.node, place.node);
      return { place, path, distance: path.length ? this.router.distance(path) : Infinity };
    }).filter((c) => Number.isFinite(c.distance) && c.distance > 150);
    const nearby = candidates.filter((c) => c.distance < 2000);
    const pool = nearby.length ? nearby : candidates;
    if (!pool.length) { this.end('No reachable destination. Dispatch is unavailable.'); return; }
    const next = pool[Math.floor(this.random() * pool.length) % pool.length];
    this.phase = 'dropoff'; this.target = next.place; this.route = next.path;
    this.from = pickup.node; this.routeTimer = this.dwell = this.rideTime = 0;
    this.rideDistance = next.distance; this.comfort = 100;
    this.message = `${this.rider}: “${next.place.name}, please. My coffee has no lid.”`;
    this.chatCooldown = 4;
    this.onEvent?.('pickup');
  }

  update(dt: number, x: number, y: number, z: number, t: CarTelemetry, jolts: Jolts, offRoad: boolean) {
    if ((this.phase !== 'pickup' && this.phase !== 'dropoff') || dt <= 0) return;
    this.timeLeft = Math.max(0, this.timeLeft - dt);
    // Expiry wins over arrival: a late delivery never earns money or rescues an expired run.
    if (this.timeLeft === 0) { this.end('Shift complete. Dispatch has logged off.'); return; }
    if (!this.warned && this.timeLeft <= 20) { this.warned = true; this.onEvent?.('warning'); }
    this.chatCooldown = Math.max(0, this.chatCooldown - dt);
    if (this.phase === 'dropoff') {
      this.rideTime += dt;
      const impact = Math.max(0, jolts.impact - 1.5) * 2.5 + Math.max(0, jolts.landing - 5) * 0.8;
      const rough = (t.braking && t.speed > 9 ? 4 : 0) + (t.slipSpeed > 5 ? 2.5 : 0) +
        (t.grounded === 0 ? 5 : 0) + (offRoad && t.speed > 3 ? 5 : 0);
      this.comfort = Math.max(0, Math.min(100, this.comfort + (rough ? -rough : 1.2) * dt - impact));
      if (!this.chatCooldown && (rough || impact > 3)) {
        const remark = impact > 3 ? 'That was not a parking assist.' : t.grounded === 0 ? 'Is the flight upgrade included?' : offRoad ? 'I think this is the sidewalk.' : t.slipSpeed > 5 ? 'The scenic route has a lot of sideways.' : 'My coffee just reached the front seat.';
        this.message = `${this.rider}: “${remark}”`; this.chatCooldown = 5;
      }
    }
    this.routeTimer -= dt;
    if (this.routeTimer <= 0 && this.target) {
      this.routeTimer = 0.8;
      const from = this.router.nearest(x, z);
      if (from !== this.from) { this.from = from; this.route = this.router.route(from, this.target.node); }
    }
    if (!this.target || !this.route.length) { this.dwell = 0; this.inZone = false; return; }
    const p = this.router.graph.nodes[this.target.node];
    this.inZone = Math.hypot(x - p[0], z - p[2]) <= STOP_RADIUS && Math.abs(y - p[1]) < 3;
    const arrived = this.inZone && t.speed < STOP_SPEED && t.grounded >= 2;
    this.dwell = arrived ? this.dwell + dt : 0;
    if (this.dwell < STOP_DWELL) return;
    if (this.phase === 'pickup') { this.pickup(); return; }
    const base = 5 + this.rideDistance * 0.012;
    const speedBonus = Math.max(0, 1 - this.rideTime / (this.rideDistance / 12 + 25)) * 8;
    const tip = base * 0.6 * this.comfort / 100;
    const paid = Math.round((base + speedBonus + tip) * 100) / 100;
    const timeBonus = Math.round(15 + speedBonus * 2);
    this.earnings = Math.round((this.earnings + paid) * 100) / 100;
    this.completed++;
    this.timeLeft += timeBonus;
    this.lastReceipt = `$${paid.toFixed(2)} · fare $${base.toFixed(2)} + speed $${speedBonus.toFixed(2)} + tip $${tip.toFixed(2)} · +${timeBonus}s`;
    this.lastPlace = this.target;
    this.onEvent?.('dropoff');
    this.dispatch(x, z);
  }

  resetPenalty() {
    if (this.phase !== 'pickup' && this.phase !== 'dropoff') return;
    this.timeLeft = Math.max(0, this.timeLeft - 5);
    if (this.phase === 'dropoff') this.comfort = Math.max(0, this.comfort - 15);
    this.dwell = 0; this.from = -1; this.routeTimer = 0;
    this.message = 'Recovery used: −5 seconds. Your rider noticed.';
    if (!this.timeLeft) this.end('Shift complete. Dispatch has logged off.');
  }

  private end(message: string) {
    this.phase = 'ended'; this.target = null; this.route = []; this.dwell = 0; this.inZone = false;
    this.message = message;
    this.onEvent?.('gameover');
  }
}
