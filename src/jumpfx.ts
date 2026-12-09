import RAPIER from '@dimforge/rapier3d-compat';
import { AIR_GRAVITY, GRAVITY, SOLID_GROUPS, type Car } from './car';
import type { CarAudio } from './audio';
import type { ChaseCamera } from './camera';
import type { Juice } from './juice';
import { CLEAN_BONUS, MIN_HANG, OVER_CAR, OVER_ROAD, OVER_WATER, jumpName, type Jump, type JumpProbe, type JumpTracker } from './jumps';

/**
 * How a jump looks and sounds (jumps.ts scores it): bullet time at the apex of a big one with the
 * camera swung round to the side, a whoosh that rises through the flight, a thump on landing, and
 * a banner with what it was. Everything here runs on real time and only steers the simulation's
 * speed through Juice; the jump's score never depends on any of it.
 */

/** Bullet time only for flights predicted at least this long at takeoff (s), this fast (m/s), this often (real s). */
const BULLET_MIN_HANG = 1.2;
const BULLET_MIN_SPEED = 12;
const BULLET_COOLDOWN = 25;
/** It eases in this close to the apex (sim s before it) and lets go this long before touchdown (sim s). */
const BULLET_APEX_LEAD = 0.3;
const BULLET_LAND_LEAD = 0.55;
/** It never holds longer than this (real s): a drop off a cliff must not crawl. */
const BULLET_MAX = 1.8;
const AIR_G = GRAVITY * AIR_GRAVITY;
/** The whoosh is full this deep into a flight (s). */
const LIFT_FULL = 1.4;
/** A landing this hard (m/s down) is a full thump. */
const THUMP_FULL = 14;
/** The banner shows for jumps this long (s), or any chained or clearing one. */
const BANNER_MIN_HANG = 0.8;
const BANNER_LIFE = 2.3;
const BANNER_COUNT = 0.55;
/** A road below counts as cleared only this far (m) under the car (and only if it isn't the road the jump left). */
const ROAD_CLEAR = 3;

const STYLE = `
  #jump-letterbox { position: fixed; inset: 0; z-index: 2; pointer-events: none; }
  #jump-letterbox i { position: absolute; left: 0; right: 0; height: 7vh; background: #000; transform: scaleY(0); }
  #jump-letterbox i:first-child { top: 0; transform-origin: 50% 0; }
  #jump-letterbox i:last-child { bottom: 0; transform-origin: 50% 100%; }
  #jump-banner { position: absolute; left: 50%; top: 23%; display: flex; flex-direction: column; align-items: center; gap: 4px; white-space: nowrap; opacity: 0; transform: translateX(-50%) rotate(-3deg); }
  #jump-banner.on { opacity: 1; transition: opacity 0.1s; }
  #jump-banner.off { opacity: 0; transition: opacity 0.35s; }
  #jump-banner.on .jb-title { animation: jb-punch 0.32s cubic-bezier(0.3, 1.7, 0.5, 1); }
  @keyframes jb-punch { 0% { transform: scale(1.9); opacity: 0; } 55% { transform: scale(0.92); opacity: 1; } 100% { transform: scale(1); } }
  .jb-title { font: italic 900 64px/1 var(--arcade-font); color: var(--arcade); -webkit-text-stroke: 11px #d40000; paint-order: stroke fill; text-transform: uppercase; filter: drop-shadow(0 6px 0 #000); }
  .jb-stats { display: flex; align-items: baseline; gap: 14px; font: italic 900 44px/1 var(--arcade-font); color: #fff; -webkit-text-stroke: 8px #000; paint-order: stroke fill; font-variant-numeric: tabular-nums; }
  .jb-stats small { font-size: 24px; -webkit-text-stroke-width: 6px; margin-left: 3px; }
  .jb-grade { font: italic 900 26px/1 var(--arcade-font); -webkit-text-stroke: 6px #000; paint-order: stroke fill; text-transform: uppercase; }
  .jb-grade.clean { color: #6dff4a; }
  .jb-grade.sketchy { color: #ffb02e; }
  .jb-extra { font: italic 800 19px/1 var(--arcade-font); color: #fff; -webkit-text-stroke: 5px #000; paint-order: stroke fill; }
  .jb-extra:empty { display: none; }
  @media (max-width: 700px), (max-height: 500px) { #jump-banner { top: 30%; scale: 0.7; } }
  @media (prefers-reduced-motion: reduce) { #jump-banner.on .jb-title { animation: none; } }
`;

/** The world as a jump sees it from above: what lies under a flight, and whether a landing is in the water. */
export function makeJumpProbe(
  physics: RAPIER.World,
  streets: { roadAt(x: number, z: number, dx: number, dz: number, slack?: number): number },
  terrain: { heightAt(x: number, z: number): number; waterAt(x: number, z: number): number },
  self: RAPIER.RigidBody,
): JumpProbe {
  const ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
  const wet = (x: number, z: number) => terrain.waterAt(x, z) > terrain.heightAt(x, z) + 0.5;
  return {
    road: (x, z, dx, dz) => streets.roadAt(x, z, dx, dz, 0),
    wet,
    below(x, y, z, dx, dz, road) {
      let over = wet(x, z) ? OVER_WATER : 0;
      ray.origin.x = x; ray.origin.y = y - 0.6; ray.origin.z = z;
      const hit = physics.castRay(ray, 30, true, undefined, SOLID_GROUPS, undefined, self);
      if (!hit) return over;
      if (hit.collider.parent()?.isFixed() === false) over |= OVER_CAR;
      else if (hit.timeOfImpact > ROAD_CLEAR) {
        const under = streets.roadAt(x, z, dx, dz, 0);
        if (under >= 0 && under !== road) over |= OVER_ROAD;
      }
      return over;
    },
  };
}

export class JumpShow {
  private readonly reduced = matchMedia('(prefers-reduced-motion: reduce)');
  private flightId = 0;
  /** This flight may get bullet time, is in it now, has had it; real seconds held, and until the next one. */
  private armed = false;
  private inBullet = false;
  private bulletDone = false;
  private held = 0;
  private cooldown = 0;
  private landings = 0;
  /** 0..1 whoosh level for the drive sound. */
  lift = 0;

  private readonly bars: HTMLElement[];
  private readonly banner: HTMLElement;
  private readonly title: HTMLElement;
  private readonly hang: HTMLElement;
  private readonly height: HTMLElement;
  private readonly heightWrap: HTMLElement;
  private readonly grade: HTMLElement;
  private readonly extra: HTMLElement;
  private bannerAge = Infinity;
  private shownHang = 0;
  private shownHeight = 0;
  private lastBar = -1;

  constructor(private readonly juice: Juice, private readonly chase: ChaseCamera, private readonly audio: CarAudio, hud: HTMLElement) {
    const style = document.createElement('style');
    style.textContent = STYLE;
    document.head.append(style);
    const box = document.createElement('div');
    box.id = 'jump-letterbox';
    box.innerHTML = '<i></i><i></i>';
    // Over the 3D scene and the speed lines, under the HUD.
    hud.before(box);
    this.bars = [...box.children] as HTMLElement[];
    this.banner = document.createElement('div');
    this.banner.id = 'jump-banner';
    this.banner.innerHTML = '<b class="jb-title"></b><div class="jb-stats"><span><span class="jb-hang">0.0</span><small>s</small></span><span class="jb-hw"><span class="jb-height">0</span><small>m up</small></span></div><div class="jb-grade"></div><div class="jb-extra"></div>';
    hud.append(this.banner);
    const q = (s: string) => this.banner.querySelector<HTMLElement>(s)!;
    this.title = q('.jb-title');
    this.hang = q('.jb-hang');
    this.height = q('.jb-height');
    this.heightWrap = q('.jb-hw');
    this.grade = q('.jb-grade');
    this.extra = q('.jb-extra');
  }

  /**
   * Every frame, before Juice and the chase camera: `dt` real seconds, `allowed` false where bullet
   * time must not happen (a timed run, the fly cam, a menu).
   */
  update(dt: number, car: Car, jumps: JumpTracker, allowed: boolean): void {
    this.cooldown = Math.max(0, this.cooldown - dt);
    const f = jumps.flight;
    const flying = jumps.flying;
    if (flying && f.id !== this.flightId) {
      // Takeoff: is this one big enough to slow down for?
      this.flightId = f.id;
      this.armed = allowed && !this.reduced.matches && this.cooldown === 0 && f.predicted >= BULLET_MIN_HANG && f.speed >= BULLET_MIN_SPEED;
      this.inBullet = this.bulletDone = false;
      this.held = 0;
    }
    let want = false;
    if (flying && this.armed && !this.bulletDone && allowed) {
      const toApex = f.vy / AIR_G;
      want = toApex < BULLET_APEX_LEAD && f.landIn > BULLET_LAND_LEAD && this.held < BULLET_MAX;
    }
    if (want && !this.inBullet) {
      this.inBullet = true;
      this.cooldown = BULLET_COOLDOWN;
      jumps.shoot(jumps.cameraSide, true);
      this.audio.slowDown();
    } else if (!want && this.inBullet) {
      this.inBullet = false;
      this.bulletDone = true;
    }
    if (this.inBullet) this.held += dt;
    this.juice.bullet(want);
    const amount = this.juice.bulletAmount;
    this.chase.cinema(amount, jumps.cameraSide);
    const bar = Math.round(amount * 100) / 100;
    if (bar !== this.lastBar) {
      this.lastBar = bar;
      const t = `scaleY(${bar})`;
      this.bars[0].style.transform = t;
      this.bars[1].style.transform = t;
    }

    const tel = car.telemetry;
    const x = flying ? Math.min(1, Math.max(0, (f.time - 0.15) / (LIFT_FULL - 0.15))) : 0;
    this.lift = x * x * (3 - 2 * x);
    if (tel.landings !== this.landings) {
      this.landings = tel.landings;
      // A real jump's touchdown: a thump by how hard it came down and how long it flew.
      if (f.time >= MIN_HANG) this.audio.thump(Math.min(1, tel.landSpeed / THUMP_FULL) * (0.55 + 0.45 * Math.min(1, f.time / 1.5)));
    }
    this.animateBanner(dt);
  }

  /** A jump was graded and banked: the banner, if it was one worth naming. */
  landed(j: Jump): void {
    if (j.hang < BANNER_MIN_HANG && j.chain < 2 && j.over === 0) return;
    this.title.textContent = j.chain > 1 ? `${jumpName(j.hang)} ×${j.chain}` : jumpName(j.hang);
    this.grade.textContent = j.clean ? `Clean landing ×${CLEAN_BONUS}` : 'Sketchy landing';
    this.grade.className = `jb-grade ${j.clean ? 'clean' : 'sketchy'}`;
    const extra: string[] = [];
    if (j.over & OVER_WATER) extra.push('over the water');
    if (j.over & OVER_CAR) extra.push('over a car');
    if (j.over & OVER_ROAD) extra.push('over the road');
    if (j.chain > 1) extra.push(`${j.chain} in a row`);
    if (j.distance >= 10) extra.push(`${Math.round(j.distance)} m long`);
    this.extra.textContent = extra.join(' · ');
    this.shownHang = j.hang;
    this.shownHeight = j.height;
    this.heightWrap.style.display = j.height >= 1 ? '' : 'none';
    this.bannerAge = this.reduced.matches ? BANNER_COUNT : 0;
    this.setNumbers(this.reduced.matches ? 1 : 0);
    this.banner.className = '';
    void this.banner.offsetWidth; // restart the punch
    this.banner.className = 'on';
  }

  /** A new shift or a reset: nothing showing, no bullet time. */
  clear(): void {
    this.banner.className = '';
    this.bannerAge = Infinity;
    this.armed = this.inBullet = false;
    this.juice.bullet(false);
  }

  private animateBanner(dt: number) {
    if (this.bannerAge === Infinity) return;
    const before = this.bannerAge;
    this.bannerAge += dt;
    if (before < BANNER_COUNT) this.setNumbers(Math.min(1, this.bannerAge / BANNER_COUNT));
    if (before < BANNER_LIFE && this.bannerAge >= BANNER_LIFE) this.banner.className = 'off';
    if (this.bannerAge > BANNER_LIFE + 0.4) this.bannerAge = Infinity;
  }

  /** Count-up: an ease-out so the numbers race, then settle on the real ones. */
  private setNumbers(t: number) {
    const e = 1 - (1 - t) ** 3;
    this.hang.textContent = (this.shownHang * e).toFixed(1);
    this.height.textContent = (this.shownHeight * e).toFixed(this.shownHeight < 10 ? 1 : 0);
  }
}
