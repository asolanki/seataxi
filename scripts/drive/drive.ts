/**
 * Drive regression suite: a scripted taxi drives every bridge, freeway and ramp in
 * scripts/drive/routes.ts on a dev server's map (`pnpm dev`; the page half is scripts/drive/page.ts,
 * which only a dev build serves) and reports what the road did to it.
 *
 *   pnpm drive --url http://localhost:5173/ [--routes a,b] [--tier desktop|phone] [--out file.json]
 *              [--steps 1-5] [--plan] [--browser ws://… | http://host:port] [--chrome path]
 *   pnpm drive --shift "Pike Place Market;Capitol Hill@988.9,95.3,-273.5,-1.567" [--seconds 120]: a naive shift from each
 *              place or start (name@x,y,z,yaw)
 *   pnpm drive compare before.json after.json
 *
 * Without --browser it launches Chrome headless (--chrome, or $CHROME, or the usual install path), in
 * one tab. The page loads once; then per route: plan it on the loaded map's route graph, park the
 * taxi at its start until the tiles are in, drive it at a fixed --steps physics steps (1/60 s each)
 * per frame with traffic and street life off. More steps per frame (the game's own catch-up on a slow
 * device, up to 5) take less wall time where frames are slow, as in a busy or GPU-less browser. Per route: how it ended, crashes (impact, where), airtime over 0.15 s (seconds,
 * where), sudden speed drops, the largest vertical jolt (maxVz, m/s²), the lowest speed once under
 * way, the worst distance off the line, and the seconds the stream left the taxi's tile unloaded. --plan only plans and prints each route's length and
 * ends. To drive another map, serve this checkout with `pnpm dev:prodmap` (production's map, or a
 * PR preview's with PR_PREVIEW=<n>: vite.prodmap.config.ts).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { browserUrl, Cdp, pastPicker, sleep, type Tab } from '../cdp.ts';
import type { DriveResult, Planned, ShiftResult } from './page';
import { ROUTES } from './routes.ts';

const TIERS = {
  desktop: { width: 1440, height: 875, deviceScaleFactor: 1, mobile: false, touch: false, throttle: 1 },
  phone: { width: 844, height: 390, deviceScaleFactor: 3, mobile: true, touch: true, throttle: 4 },
} as const;
type TierName = keyof typeof TIERS;

/** One route's drive, as written to --out. */
export interface Drive extends Partial<DriveResult> {
  why: string;
  /** Planned length (m), and wall seconds for the whole route (planning, settling, driving). */
  length?: number;
  wall: number;
}

export interface Suite { url: string; tier: TierName; steps: number; date: string; routes: Record<string, Drive> }

async function driveRoute(tab: Tab, name: string, throttle: number): Promise<Drive> {
  const t0 = Date.now();
  const wall = () => Math.round((Date.now() - t0) / 1000);
  await tab.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const planned = await tab.eval<Planned | { err: string }>(`__drive.plan(${JSON.stringify(ROUTES[name])})`);
  if ('err' in planned) return { done: false, why: `plan: ${planned.err}`, wall: wall() };
  await tab.eval(`__drive.place(${JSON.stringify(planned)})`);
  await tab.until('__drive.settled()', 240_000, `the ${name} start's tiles`);
  // A few more seconds for the last colliders and shader links to land.
  await sleep(2000);
  await tab.send('Page.bringToFront');
  await tab.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  await tab.eval('__drive.go()');
  let last = -1, still = 0;
  for (;;) {
    await sleep(2000);
    const s = await tab.eval<{ done: boolean; t: number; s: number; total: number }>('__drive.status()');
    // A hidden tab gets no animation frames: the drive would stall, not slow down.
    still = s.t === last ? still + 2 : 0;
    last = s.t;
    if (still >= 60) throw new Error(`no frames for 60 s on ${name} at ${Math.round(s.s)} m: is the tab hidden?`);
    if (process.stderr.isTTY) process.stderr.write(`  ${name}: ${Math.round(s.s)}/${s.total} m, ${Math.round(s.t)} s\x1b[K\r`);
    if (s.done) break;
  }
  await tab.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const r = await tab.eval<DriveResult>('__drive.result()');
  return { ...r, length: planned.length, wall: wall() };
}

/** A naive shift from the map place `name` (see page.ts shiftGo). */
async function driveShift(tab: Tab, name: string, seconds: number, throttle: number): Promise<ShiftResult> {
  const err = await tab.eval<string | null>(`__drive.shiftAt(${JSON.stringify(name)})`);
  if (err) throw new Error(err);
  await tab.until('__drive.settled()', 240_000, `${name}'s tiles`);
  await sleep(2000);
  await tab.send('Page.bringToFront');
  await tab.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  await tab.eval(`__drive.shiftGo(${seconds})`);
  for (;;) {
    await sleep(2000);
    const s = await tab.eval<ShiftResult>('__drive.shiftStatus()');
    if (process.stderr.isTTY) process.stderr.write(`  ${name}: ${Math.round(s.t)} s, ${s.drops.length} rides\x1b[K\r`);
    if (s.done) { await tab.send('Emulation.setCPUThrottlingRate', { rate: 1 }); return s; }
  }
}

const at = (x: number, z: number) => `${x},${z}`;

/** One cell: how the route went, empty problems shown as a tick. */
function summary(d: Drive | undefined) {
  if (!d) return '–';
  const out: string[] = [];
  if (d.why !== 'end') out.push(d.why);
  for (const [, impact, x, z] of d.crashes ?? []) out.push(`crash ${impact} @ ${at(x, z)}`);
  for (const [, x, z, secs] of d.airs ?? []) out.push(`air ${secs} s @ ${at(x, z)}`);
  return out.length ? out.join('; ') : 'clean';
}

/** Markdown: one row per route. */
function table(s: Suite) {
  const rows = ['| route | result | crashes | airs | speed drops | maxVz | min mph | off line m | unloaded s | length m |', '|---|---|---|---|---|---|---|---|---|---|'];
  for (const [name, d] of Object.entries(s.routes)) {
    const crashes = (d.crashes ?? []).map(([, impact, x, z]) => `${impact} @ ${at(x, z)}`).join(', ') || '–';
    const airs = (d.airs ?? []).map(([, x, z, secs]) => `${secs} s @ ${at(x, z)}`).join(', ') || '–';
    const drops = (d.drops ?? []).map(([sAt, mph]) => `${mph} @ ${sAt} m`).join(', ') || '–';
    rows.push(`| ${name} | ${d.why} | ${crashes} | ${airs} | ${drops} | ${d.maxVz ?? '–'} | ${d.minMph ?? '–'} | ${d.maxCross ?? '–'} | ${d.unready ?? '–'} | ${d.length ?? '–'} |`);
  }
  return rows.join('\n');
}

/** A route is worse when it ends earlier, or crashes or leaves the ground more (count, or longest). */
function worse(a: Drive, b: Drive) {
  if (a.why === 'end' && b.why !== 'end') return true;
  const hardest = (d: Drive) => Math.max(0, ...(d.crashes ?? []).map((c) => c[1]));
  const longest = (d: Drive) => Math.max(0, ...(d.airs ?? []).map((c) => c[3]));
  return (b.crashes?.length ?? 0) > (a.crashes?.length ?? 0) || hardest(b) > hardest(a) + 1
    || (b.airs?.length ?? 0) > (a.airs?.length ?? 0) || longest(b) > longest(a) + 0.1;
}

function compare(before: Suite, after: Suite) {
  const rows = ['| route | before | after | |', '|---|---|---|---|'];
  for (const name of new Set([...Object.keys(before.routes), ...Object.keys(after.routes)])) {
    const a = before.routes[name], b = after.routes[name];
    const mark = a && b ? (worse(a, b) ? '**worse**' : worse(b, a) ? 'better' : '') : '';
    rows.push(`| ${name} | ${summary(a)} | ${summary(b)} | ${mark} |`);
  }
  return rows.join('\n');
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      url: { type: 'string', default: 'http://localhost:5173/' },
      routes: { type: 'string' },
      tier: { type: 'string', default: 'desktop' },
      out: { type: 'string' },
      plan: { type: 'boolean', default: false },
      steps: { type: 'string', default: '1' },
      browser: { type: 'string' },
      chrome: { type: 'string' },
      shift: { type: 'string' },
      seconds: { type: 'string', default: '120' },
    },
  });
  if (positionals[0] === 'compare') {
    const load = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as Suite;
    console.log(compare(load(positionals[1]), load(positionals[2])));
    return;
  }
  const names = values.shift ? [] : values.routes ? values.routes.split(',') : Object.keys(ROUTES);
  const unknown = names.filter((n) => !ROUTES[n]);
  if (unknown.length) throw new Error(`unknown routes: ${unknown.join(', ')} (known: ${Object.keys(ROUTES).join(', ')})`);
  const tier = values.tier as TierName;
  const t = TIERS[tier];
  if (!t) throw new Error(`unknown tier ${tier}`);
  const steps = Number(values.steps);
  if (!(steps >= 1 && steps <= 5)) throw new Error('--steps must be 1 to 5');
  const cdp = await Cdp.connect(await browserUrl(values.browser, values.chrome));
  const tab = await cdp.openTab();
  const suite: Suite = { url: values.url, tier, steps, date: new Date().toISOString(), routes: {} };
  try {
    await tab.send('Page.enable');
    await tab.send('Runtime.enable');
    await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `import("/scripts/drive/page.ts").then((m) => m.install(${steps}))` });
    await tab.send('Emulation.setDeviceMetricsOverride', { width: t.width, height: t.height, deviceScaleFactor: t.deviceScaleFactor, mobile: t.mobile });
    await tab.send('Emulation.setTouchEmulationEnabled', { enabled: t.touch, maxTouchPoints: t.touch ? 5 : 1 });
    await tab.send('Page.navigate', { url: pastPicker(values.url) });
    await tab.until('!!window.__drive && !!window.__game && performance.getEntriesByName("seataxi-deferred-done").length > 0', 300_000, 'the map');
    const shifts: Record<string, ShiftResult> = {};
    for (const place of values.shift?.split(';') ?? []) {
      const r = shifts[place] = await driveShift(tab, place, Number(values.seconds), t.throttle);
      console.log(`${place.split('@')[0]}: first pickup ${r.pickups[0] ?? '–'} s, first drop-off ${r.drops[0] ?? '–'} s, ` +
        `${r.drops.filter((d) => d <= 60).length} rides in the first minute, ${r.drops.length} in ${Math.round(r.t)} s (${r.why}), ` +
        `${r.late} late, ${r.resets} resets, ${r.incidents} incidents, ${r.crashes} crashes, $${r.earnings.toFixed(2)}; drop-offs at ${r.drops.join(', ') || '–'} s`);
      if (values.out) writeFileSync(values.out, JSON.stringify({ url: values.url, tier, date: suite.date, shifts }));
    }
    for (const name of names) {
      if (values.plan) {
        const p = await tab.eval<Planned | { err: string }>(`__drive.plan(${JSON.stringify(ROUTES[name])})`);
        console.log('err' in p ? `${name}: ${p.err}` : `${name}: ${p.length} m, ${p.pts.length} points, ${p.pts[0].slice(0, 2).map(Math.round)} (y ${p.y0.toFixed(1)}) -> ${p.pts[p.pts.length - 1].slice(0, 2).map(Math.round)}, slowest ${Math.min(...p.pts.map((q) => q[2])).toFixed(1)} m/s`);
        continue;
      }
      const d = await driveRoute(tab, name, t.throttle);
      suite.routes[name] = d;
      process.stderr.write(`\x1b[K${name}: ${summary(d)} (${d.wall} s)\n`);
      if (values.out) writeFileSync(values.out, JSON.stringify(suite));
    }
  } finally {
    await tab.close();
    cdp.close();
  }
  if (!values.plan && !values.shift) console.log(table(suite));
}

await main();
process.exit(0);
