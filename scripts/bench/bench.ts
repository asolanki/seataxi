/**
 * Frame benchmark: scripted, seeded, fixed-step drives at three spots, at the desktop tier and at
 * the phone tier (844×390 @3x, touch, 4x CPU throttle), against a dev server (`pnpm dev`; the page
 * half is scripts/bench/page.ts, which only a dev build serves).
 *
 *   pnpm bench --url http://localhost:5173/ [--runs 3] [--tiers desktop,phone,portrait] [--spots downtown,freeway,capitol]
 *              [--seconds 60] [--realtime] [--out results.json] [--profile dir] [--shots dir] [--browser ws://… | http://host:port]
 *   pnpm bench compare before.json after.json
 *
 * Without --browser it launches Chrome headless (--chrome, or $CHROME, or the usual install path).
 * Each drive loads the page fresh, parks the taxi at the spot until its tiles, the region and the far
 * field are in, then drives the route for --seconds of game time at a fixed 1/60 s per frame. Per
 * drive: main-loop CPU per frame (median/p95/max), the profiler's sections (mean ms per frame),
 * main-thread busy time per frame (DevTools TaskDuration, includes work outside the loop), GPU ms,
 * draw calls, triangles, the same three per render pass (shadow map, main scene, post, minimap),
 * JS heap, long tasks, and the fingerprint (taxi pose, agent-spawn hash, fares) that a
 * behaviour-neutral change must leave identical. --profile saves a .cpuprofile per drive; --shots
 * saves the canvas of each drive's last frame as <tier>-<spot>-<run>.png (a fixed-step drive ends
 * on the same frame every run, so two builds' shots can be diffed).
 *
 * --realtime drives --seconds of wall time on the real clock instead: a slow frame makes the loop
 * catch up with extra physics steps, as a player gets. It adds fps, the frame interval and the
 * physics steps per frame. The drive is not repeatable then, so its fingerprint is not compared.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { browserUrl, Cdp, pastPicker, sleep, type Tab } from '../cdp.ts';
import type { BenchResult, PassName } from './page';

const TIERS = {
  desktop: { width: 1440, height: 875, deviceScaleFactor: 1, mobile: false, touch: false, throttle: 1 },
  phone: { width: 844, height: 390, deviceScaleFactor: 3, mobile: true, touch: true, throttle: 4 },
  /** The phone held upright, as most are: the chase camera's tallest lens (src/camera.ts screenFov). */
  portrait: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, touch: true, throttle: 4 },
} as const;
type TierName = keyof typeof TIERS;

/** One drive's numbers, as written to --out. */
export interface Drive {
  tier: TierName;
  spot: string;
  run: number;
  frames: number;
  wallFps: number;
  cpu: { median: number; p95: number; max: number; mean: number };
  /** Main-thread busy ms per frame: every task, not just the game loop. */
  busy: number;
  sections: Record<string, number>;
  gpu: number | null;
  calls: number;
  triangles: number;
  /** Per render pass, medians over frames (GPU ms null without timer queries). */
  passes?: Record<PassName, PassStats>;
  heapMB: number;
  longTasks: { count: number; ms: number };
  coarse: boolean;
  fingerprint: BenchResult['fingerprint'];
  /** --realtime only: frames per second, ms between frame starts, physics steps per frame, % of frames with 2+ steps. */
  realtime?: { fps: number; interval: { median: number; p95: number; max: number }; steps: { mean: number; max: number }; multi: number };
  /** Once a second: frame, taxi x, z, live traffic, live street life, seeded draws (to find where two runs part). */
  trace: number[][];
}

interface PassStats { calls: number; triangles: number; gpu: number | null }

const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);

async function drive(tab: Tab, url: string, tier: TierName, spot: string, run: number, seconds: number, throttle: number, realtime: boolean, profileDir?: string, shotDir?: string): Promise<Drive> {
  const t = TIERS[tier];
  await tab.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await tab.send('Emulation.setDeviceMetricsOverride', { width: t.width, height: t.height, deviceScaleFactor: t.deviceScaleFactor, mobile: t.mobile });
  await tab.send('Emulation.setTouchEmulationEnabled', { enabled: t.touch, maxTouchPoints: t.touch ? 5 : 1 });
  await tab.send('Page.navigate', { url: pastPicker(url) });
  await tab.until('!!window.__bench && !!window.__game && performance.getEntriesByName("seataxi-first-frame").length > 0', 240_000, 'the first frame');
  // Move the taxi only once the spawn ring, region and far field are in: a move before that
  // livelocks the stream on origin/main (StreamWorld.waitForArea re-pins the focus to the spawn).
  await tab.until('performance.getEntriesByName("seataxi-deferred-done").length > 0', 240_000, 'the deferred region and far field');
  await tab.eval(`__bench.place(${JSON.stringify(spot)})`);
  await tab.until('__bench.settled()', 240_000, `the ${spot} tiles`);
  // A few more seconds for the last colliders and shader links to land.
  await sleep(3000);
  await tab.send('Page.bringToFront');
  await tab.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  if (profileDir) {
    await tab.send('Profiler.enable');
    await tab.send('Profiler.setSamplingInterval', { interval: 250 });
    await tab.send('Profiler.start');
  }
  const metric = async () => {
    const { metrics } = await tab.send<{ metrics: { name: string; value: number }[] }>('Performance.getMetrics');
    return Object.fromEntries(metrics.map((m) => [m.name, m.value])) as Record<string, number>;
  };
  const m0 = await metric();
  const wall0 = Date.now();
  const coarse = await tab.eval<boolean>(`(__bench.start(${seconds}, undefined, ${realtime}, ${!!shotDir}), matchMedia('(pointer: coarse)').matches)`);
  let last = '';
  let stalled = 0;
  let prev = -1;
  for (;;) {
    await sleep(2000);
    const s = await tab.eval<{ frames: number; target: number; done: boolean; progress: number }>('__bench.status()');
    // A hidden tab gets no animation frames: the drive would stall, not slow down.
    stalled = s.frames === prev ? stalled + 2 : 0;
    prev = s.frames;
    if (stalled >= 30) throw new Error(`no frames for 30 s at frame ${s.frames}: is the tab hidden?`);
    const line = `  ${tier} ${spot} run ${run}: frame ${s.frames}/${s.target}, ${s.progress} m`;
    if (line !== last) process.stderr.write(`${line}\r`);
    last = line;
    if (s.done) break;
  }
  process.stderr.write('\n');
  const wall = (Date.now() - wall0) / 1000;
  const m1 = await metric();
  if (profileDir) {
    const { profile } = await tab.send<{ profile: unknown }>('Profiler.stop');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, `${tier}-${spot}-${run}.cpuprofile`), JSON.stringify(profile));
  }
  await tab.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const heap = await tab.send<{ usedSize: number }>('Runtime.getHeapUsage');
  const r = await tab.eval<BenchResult>('__bench.result()');
  if (shotDir && r.shot) {
    mkdirSync(shotDir, { recursive: true });
    writeFileSync(join(shotDir, `${tier}-${spot}-${run}.png`), Buffer.from(r.shot.slice(r.shot.indexOf(',') + 1), 'base64'));
  }
  const n = r.frames.length;
  const sorted = r.frames.slice().sort((a, b) => a - b);
  const sections: Record<string, number> = {};
  for (const [k, v] of Object.entries(r.sections)) sections[k] = round(v.reduce((a, b) => a + b, 0) / n, 3);
  const gpu = r.gpu.slice().sort((a, b) => a - b);
  const median = (xs: number[]) => (xs.length ? quantile(xs.slice().sort((a, b) => a - b), 0.5) : null);
  const passes = Object.fromEntries(Object.entries(r.passes).map(([k, p]) => {
    const ms = median(p.gpu);
    return [k, { calls: median(p.calls) ?? 0, triangles: median(p.triangles) ?? 0, gpu: ms === null ? null : round(ms, 3) }];
  })) as Record<PassName, PassStats>;
  const interval = r.interval.slice().sort((a, b) => a - b);
  return {
    tier, spot, run, frames: n, wallFps: round(n / wall, 1),
    cpu: { median: round(quantile(sorted, 0.5)), p95: round(quantile(sorted, 0.95)), max: round(sorted[n - 1]), mean: round(mean(sorted)) },
    busy: round(((m1.TaskDuration - m0.TaskDuration) * 1000) / n),
    sections,
    gpu: gpu.length ? round(quantile(gpu, 0.5)) : null,
    calls: Math.round(quantile(r.calls.slice().sort((a, b) => a - b), 0.5)),
    triangles: Math.round(quantile(r.triangles.slice().sort((a, b) => a - b), 0.5)),
    passes,
    heapMB: round(heap.usedSize / 1e6, 1),
    longTasks: { count: r.longTasks.length, ms: Math.round(r.longTasks.reduce((a, [, d]) => a + d, 0)) },
    coarse,
    fingerprint: r.fingerprint,
    ...(realtime && {
      realtime: {
        fps: round((1000 * interval.length) / interval.reduce((a, b) => a + b, 0), 1),
        interval: { median: round(quantile(interval, 0.5)), p95: round(quantile(interval, 0.95)), max: round(interval[interval.length - 1]) },
        steps: { mean: round(mean(r.steps), 3), max: Math.max(...r.steps) },
        multi: round((100 * r.steps.filter((s) => s > 1).length) / r.steps.length, 1),
      },
    }),
    trace: r.trace,
  };
}

/** Median, min and max over runs of one number per drive. */
function spread(drives: Drive[], pick: (d: Drive) => number) {
  const v = drives.map(pick).sort((a, b) => a - b);
  return { median: v[Math.floor(v.length / 2)], min: v[0], max: v[v.length - 1] };
}

const fmt = (s: { median: number; min: number; max: number }) => s.min === s.max ? `${round(s.median)}` : `${round(s.median)} (${round(s.min)}–${round(s.max)})`;

/** Markdown summary: one row per tier and spot, medians over runs with their range. */
function table(drives: Drive[]) {
  const groups = new Map<string, Drive[]>();
  for (const d of drives) groups.set(`${d.tier} ${d.spot}`, [...(groups.get(`${d.tier} ${d.spot}`) ?? []), d]);
  const real = !!drives[0]?.realtime;
  const rows = real
    ? ['| tier | spot | runs | fps | frame interval median | interval p95 | interval max | physics steps/frame | frames with 2+ steps | cpu median | cpu p95 | busy/frame |', '|---|---|---|---|---|---|---|---|---|---|---|---|']
    : ['| tier | spot | runs | cpu median | cpu p95 | cpu max | busy/frame | gpu | calls | tris | heap MB | long tasks | fingerprint |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|'];
  const sectionRows: string[] = [];
  const passRows: string[] = [];
  for (const [key, ds] of groups) {
    const prints = new Set(ds.map((d) => JSON.stringify(d.fingerprint)));
    const f = ds[0].fingerprint;
    const cells = real
      ? [fmt(spread(ds, (d) => d.realtime!.fps)), fmt(spread(ds, (d) => d.realtime!.interval.median)), fmt(spread(ds, (d) => d.realtime!.interval.p95)), fmt(spread(ds, (d) => d.realtime!.interval.max)), fmt(spread(ds, (d) => d.realtime!.steps.mean)), `${fmt(spread(ds, (d) => d.realtime!.multi))}%`, fmt(spread(ds, (d) => d.cpu.median)), fmt(spread(ds, (d) => d.cpu.p95)), fmt(spread(ds, (d) => d.busy))]
      : [fmt(spread(ds, (d) => d.cpu.median)), fmt(spread(ds, (d) => d.cpu.p95)), fmt(spread(ds, (d) => d.cpu.max)), fmt(spread(ds, (d) => d.busy)), ds[0].gpu === null ? 'n/a' : fmt(spread(ds, (d) => d.gpu ?? 0)), `${ds[0].calls}`, `${ds[0].triangles}`, fmt(spread(ds, (d) => d.heapMB)), fmt(spread(ds, (d) => d.longTasks.count)), prints.size === 1 ? `${f.poseHash}/${f.spawnHash} ${f.spawns} agents, ${f.progress}/${f.routeLength} m` : `**differs across runs** (${prints.size})`];
    rows.push(`| ${key.replace(' ', ' | ')} | ${ds.length} | ${cells.join(' | ')} |`);
    const names = [...new Set(ds.flatMap((d) => Object.keys(d.sections)))].sort((a, b) => (ds[0].sections[b] ?? 0) - (ds[0].sections[a] ?? 0));
    sectionRows.push(`| ${key} | ${names.map((k) => `${k} ${round(spread(ds, (d) => d.sections[k] ?? 0).median)}`).join(', ')} |`);
    if (ds[0].passes) passRows.push(...passTable(ds, key));
  }
  const passes = passRows.length ? ['', '| tier | spot | pass | draw calls | triangles | gpu ms |', '|---|---|---|---|---|---|', ...passRows] : [];
  return [...rows, '', '| tier spot | sections, mean ms per frame (median over runs) |', '|---|---|', ...sectionRows, ...passes].join('\n');
}

/** One row per render pass: medians over runs of the per-frame medians. */
function passTable(ds: Drive[], key: string) {
  return Object.keys(ds[0].passes!).map((name) => {
    const pick = (f: (p: PassStats) => number | null) => (d: Drive) => f(d.passes![name as PassName]) ?? 0;
    const gpu = ds[0].passes![name as PassName].gpu === null ? 'n/a' : fmt(spread(ds, pick((p) => p.gpu)));
    return `| ${key.replace(' ', ' | ')} | ${name} | ${fmt(spread(ds, pick((p) => p.calls)))} | ${fmt(spread(ds, pick((p) => p.triangles)))} | ${gpu} |`;
  });
}

/** Before/after: medians over runs and the change. */
function compare(before: Drive[], after: Drive[]) {
  const keys = [...new Set(before.map((d) => `${d.tier} ${d.spot}`))];
  const real = !!before[0]?.realtime;
  const rows = real
    ? ['| tier | spot | fps before → after | frame interval median | interval p95 | physics steps/frame | frames with 2+ steps | cpu median | cpu p95 |', '|---|---|---|---|---|---|---|---|---|']
    : ['| tier | spot | cpu median before → after | cpu p95 before → after | busy/frame before → after | fingerprint |', '|---|---|---|---|---|---|'];
  for (const key of keys) {
    const b = before.filter((d) => `${d.tier} ${d.spot}` === key), a = after.filter((d) => `${d.tier} ${d.spot}` === key);
    if (!a.length) continue;
    const cell = (pick: (d: Drive) => number) => {
      const x = spread(b, pick).median, y = spread(a, pick).median;
      return `${round(x)} → ${round(y)} (${y >= x ? '+' : ''}${Math.round(((y - x) / x) * 100)}%)`;
    };
    if (real) {
      rows.push(`| ${key.replace(' ', ' | ')} | ${[cell((d) => d.realtime!.fps), cell((d) => d.realtime!.interval.median), cell((d) => d.realtime!.interval.p95), cell((d) => d.realtime!.steps.mean), cell((d) => d.realtime!.multi), cell((d) => d.cpu.median), cell((d) => d.cpu.p95)].join(' | ')} |`);
      continue;
    }
    // A drive that already varies run to run before the change (wall-clock tile streaming can tip a
    // close call) passes when every outcome after it is one the before runs also produced.
    const prints = (ds: Drive[]) => new Set(ds.map((d) => JSON.stringify(d.fingerprint)));
    const pb = prints(b), pa = prints(a);
    const verdict = pb.size === 1 && pa.size === 1 && pb.has([...pa][0]) ? 'identical'
      : [...pa].every((p) => pb.has(p)) ? `same outcomes (${pb.size} before, ${pa.size} after; varies run to run before too)`
      : '**differs**';
    rows.push(`| ${key.replace(' ', ' | ')} | ${cell((d) => d.cpu.median)} | ${cell((d) => d.cpu.p95)} | ${cell((d) => d.busy)} | ${verdict} |`);
  }
  // Per pass, when both sides measured passes: draw calls, triangles and GPU ms, medians over runs.
  const passRows: string[] = [];
  for (const key of keys) {
    const b = before.filter((d) => `${d.tier} ${d.spot}` === key && d.passes), a = after.filter((d) => `${d.tier} ${d.spot}` === key && d.passes);
    if (!a.length || !b.length) continue;
    for (const name of Object.keys(a[0].passes!) as PassName[]) {
      const cell = (f: (p: PassStats) => number | null, d = 2) => {
        if (f(b[0].passes![name]) === null || f(a[0].passes![name]) === null) return 'n/a';
        const x = spread(b, (r) => f(r.passes![name])!).median, y = spread(a, (r) => f(r.passes![name])!).median;
        return `${round(x, d)} → ${round(y, d)}${x ? ` (${y >= x ? '+' : ''}${Math.round(((y - x) / x) * 100)}%)` : ''}`;
      };
      passRows.push(`| ${key.replace(' ', ' | ')} | ${name} | ${cell((p) => p.calls, 0)} | ${cell((p) => p.triangles, 0)} | ${cell((p) => p.gpu)} |`);
    }
  }
  if (passRows.length) rows.push('', '| tier | spot | pass | draw calls before → after | triangles before → after | gpu ms before → after |', '|---|---|---|---|---|---|', ...passRows);
  return rows.join('\n');
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      url: { type: 'string', default: 'http://localhost:5173/' },
      runs: { type: 'string', default: '1' },
      tiers: { type: 'string', default: 'desktop,phone' },
      spots: { type: 'string', default: 'downtown,freeway,capitol' },
      seconds: { type: 'string', default: '60' },
      out: { type: 'string' },
      profile: { type: 'string' },
      throttle: { type: 'string' },
      browser: { type: 'string' },
      realtime: { type: 'boolean', default: false },
      chrome: { type: 'string' },
      shots: { type: 'string' },
    },
  });
  if (positionals[0] === 'compare') {
    const load = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as Drive[];
    console.log(compare(load(positionals[1]), load(positionals[2])));
    return;
  }
  const cdp = await Cdp.connect(await browserUrl(values.browser, values.chrome));
  const tab = await cdp.openTab();
  await tab.send('Page.enable');
  await tab.send('Runtime.enable');
  await tab.send('Performance.enable');
  // The page half installs itself before the game boots (seeded random, fixed step, frozen agents).
  await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: 'import("/scripts/bench/page.ts").then((m) => m.install())' });
  const drives: Drive[] = [];
  try {
    for (let run = 1; run <= Number(values.runs); run++) {
      for (const tier of values.tiers.split(',') as TierName[]) {
        for (const spot of values.spots.split(',')) {
          const throttle = values.throttle ? Number(values.throttle) : TIERS[tier].throttle;
          const d = await drive(tab, values.url, tier, spot, run, Number(values.seconds), throttle, values.realtime, values.profile, values.shots);
          drives.push(d);
          console.error(`  ${tier} ${spot} run ${run}: cpu median ${d.cpu.median} p95 ${d.cpu.p95} max ${d.cpu.max} ms, busy ${d.busy} ms/frame, ${d.realtime ? `${d.realtime.fps} fps, ${d.realtime.steps.mean} steps/frame` : `${d.wallFps} fps, fingerprint ${d.fingerprint.poseHash}/${d.fingerprint.spawnHash}`}`);
          if (values.out) writeFileSync(values.out, JSON.stringify(drives, null, 1));
        }
      }
    }
  } finally {
    await tab.close();
    cdp.close();
  }
  console.log(table(drives));
}

await main();
process.exit(0);
