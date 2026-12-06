// Headless checks for the daily shift: variety across days, determinism of a replayed shift,
// every start place dealing riders, the leaderboard handle rules and the API client's failure
// modes. Needs the built map (public/map: map.json, map.bin and districts/, plain or .gz). Run: pnpm check:daily
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import type { CarTelemetry } from '../src/car.ts';
import { addDays, BoardError, checkHandle, dailyShift, fetchBoard, postScore, seattleDate, type DailyShift } from '../src/daily.ts';
import { FareGame } from '../src/fares.ts';
import { DAILY_STARTS, DAILY_THEMES, SCENARIOS } from '../src/lore.ts';
import { Router, type Place } from '../src/routing.ts';
<<<<<<< HEAD
import { decodeBackbone, type DistrictsMeta, type RouteMeta } from '../src/districts.ts';
import { decodeDistrict } from '../src/tables.ts';
=======
import { decodeTables, type TablesMeta } from '../src/tables.ts';
import { parseSubmission } from '../worker/submission.ts';
>>>>>>> origin/main

// fares.ts reads SeaTaxi's autonomy level from localStorage.
const store = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
});

const read = (path: string) => {
  const bytes = existsSync(path) ? readFileSync(path) : gunzipSync(readFileSync(`${path}.gz`));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) as ArrayBuffer;
};
const meta = JSON.parse(new TextDecoder().decode(read('public/map/map.json'))) as { places: Place[]; route: RouteMeta; districts: DistrictsMeta };
// The whole city resident, like a taxi that has driven everywhere: offers must not depend on it
// (ride lengths come from the backbone alone), and every start place's streets are in.
const router = new Router(decodeBackbone(meta, read('public/map/map.bin')));
meta.districts.list.forEach((d, k) => router.attach(decodeDistrict(read(`public/map/districts/${d.id}.bin`), k).route));
const places = meta.places;
const node = (n: number) => router.node(n)!;

let failures = 0;
function check(ok: boolean, what: string) {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
}

const idle: CarTelemetry = {
  speed: 0, forwardSpeed: 0, throttle: 0, braking: false, boosting: false, drifting: false, slipSpeed: 0, slipAngle: 0, grounded: 4, rear: [], torque: 0,
  airTime: 0, wheelSpin: 0, scrape: 0, landings: 0, landSpeed: 0, landAt: { x: 0, y: 0, z: 0 },
};
const airborne: CarTelemetry = { ...idle, grounded: 0 };
const still = { impact: 0, landing: 0, hit: 0, kind: null };

function dailyGame(day: DailyShift, x: number, z: number) {
  const game = new FareGame(router, places);
  game.start(x, z, { slot: day.slot, dispatch: day.dispatch(), chatter: day.chatter(), boost: day.boost, bountyRate: 1 });
  return game;
}

const offerLine = (o: FareGame['offers'][number]) =>
  `${o.rider} (${o.scenario.label}) ${o.place.name} -> ${o.dest.name} ${o.tier} $${o.fare.toFixed(2)}`;

/** The first `n` riders dispatch offers from a fixed spot when nobody gets picked up (they give up and are replaced). */
function firstOffers(day: DailyShift, at: Place, n: number): string[] {
  const [x, y, z] = node(at.node);
  const game = dailyGame(day, x, z);
  const seen = new Map<number, string>();
  for (let t = 0; seen.size < n && t < 400; t++) {
    for (const o of game.offers) if (!seen.has(o.id)) seen.set(o.id, offerLine(o));
    // Airborne: never stops in a ring, so the riders wait out their patience.
    game.update(1, x, y, z, airborne, still, false);
  }
  return [...seen.values()].slice(0, n);
}

/** A scripted shift: always take the focused rider, drive straight to them and on to their stop. */
function scriptedShift(day: DailyShift, rides: number) {
  const { x, z } = day.start;
  const game = dailyGame(day, x, z);
  const log: string[] = [];
  const at = (p: Place, seconds: number) => {
    const [px, py, pz] = node(p.node);
    for (let t = 0; t < seconds; t += 0.25) game.update(0.25, px, py, pz, idle, still, false);
  };
  for (let i = 0; i < rides && (game.phase === 'pickup' || game.phase === 'dropoff'); i++) {
<<<<<<< HEAD
    log.push(`offers: ${game.offers.map(offerLine).join(' | ')}`);
    // A rider waiting right at the last drop-off boards during the dwell there: drive them on.
    if (game.phase === 'pickup') {
=======
    // A rider waiting where the last one got out is already aboard.
    if (game.phase === 'pickup') {
      log.push(`offers: ${game.offers.map(offerLine).join(' | ')}`);
>>>>>>> origin/main
      const offer = game.focused ?? game.offers[0];
      if (!offer) break;
      at(offer.place, 6 + i);
    }
    log.push(`picked up ${game.rider}, heading to ${game.target?.name}`);
    at(game.target!, 20 + 3 * i);
    if (game.lastRide) log.push(`dropped: $${game.lastRide.yours.toFixed(2)} ${game.lastRide.stars}* · said "${game.speech.text}"`);
  }
  log.push(`earnings $${game.earnings.toFixed(2)} after ${game.completed} rides`);
  return log;
}

// 1. Variety: two weeks around today.
const today = seattleDate();
console.log(`\nSeattle today: ${today}\n`);
const fixed = places.find((p) => p.name === 'Westlake Center')!;
const days = Array.from({ length: 14 }, (_, i) => dailyShift(addDays(today, i - 1), places, router));
for (const day of days) {
  console.log(`${day.date}${day.date === today ? ' (today)' : ''} · start ${day.start.label} · slot ${day.slot.id} · ${day.weather.label}`);
  console.log(`  theme: ${day.theme.line}`);
  for (const line of firstOffers(day, fixed, 5)) console.log(`    ${line}`);
}
const distinct = (f: (d: DailyShift) => string) => new Set(days.map(f)).size;
console.log();
// Any 14 days cover two halves of the start rota at worst, so at least 7 different starts.
check(distinct((d) => d.start.label) >= 7, `start places vary: ${distinct((d) => d.start.label)} different over 14 days`);
check(days.every((d, i) => !i || d.start.label !== days[i - 1].start.label), 'no two days in a row start in the same place');
check(distinct((d) => d.slot.id) === 4, `slots vary: ${distinct((d) => d.slot.id)}`);
check(days.every((d, i) => !i || d.slot.id !== days[i - 1].slot.id), 'no two days in a row in the same slot');
check(distinct((d) => d.weather.label) >= 3, `weather varies: ${distinct((d) => d.weather.label)}`);
check(distinct((d) => d.theme.line) >= 5, `themes vary: ${distinct((d) => d.theme.line)}`);
check(distinct((d) => firstOffers(d, fixed, 3).join()) === 14, 'every day deals different riders at the same spot');

// 2. Determinism: same day, same driving, same shift; a different day differs.
const day = days[1];
const a = scriptedShift(day, 6), b = scriptedShift(dailyShift(day.date, places, router), 6);
console.log(`\nScripted replay of ${day.date} (${day.start.label}):`);
for (const line of a) console.log(`  ${line}`);
check(JSON.stringify(a) === JSON.stringify(b), 'replaying the same day with the same inputs gives an identical offer and ride sequence');
check(a.filter((l) => l.startsWith('dropped')).length >= 3, 'the scripted replay completes rides');
check(JSON.stringify(scriptedShift(days[2], 6)) !== JSON.stringify(a), 'the next day plays differently');
check(stringifyFirst(day) === stringifyFirst(day), 'offers from a fixed spot are stable across calls');
function stringifyFirst(d: DailyShift) { return firstOffers(d, fixed, 5).join('\n'); }

// 2b. Licence strikes: escalating fines, and the retraining pause delays the dealt riders without changing them.
/** Offers from a fixed spot (riders waiting out their patience) and the second each appeared; `strikes` land at the start. */
function offerTimeline(d: DailyShift, at: Place, n: number, strikes: number) {
  const [x, y, z] = node(at.node);
  const game = dailyGame(d, x, z);
  const fines = Array.from({ length: strikes }, () => game.incident('pedestrian', 'crosswalk', 1));
  const seen = new Map<number, { line: string; t: number }>();
  let pausedDeals = 0;
  for (let t = 0; seen.size < n && t < 600; t++) {
    for (const o of game.offers) {
      if (seen.has(o.id)) continue;
      seen.set(o.id, { line: offerLine(o), t });
      if (game.retraining > 0) pausedDeals++;
    }
    game.update(1, x, y, z, airborne, still, false);
  }
  return { game, fines, pausedDeals, offers: [...seen.values()].slice(0, n) };
}
const calm = offerTimeline(day, fixed, 8, 0);
const struck = offerTimeline(day, fixed, 8, 5);
console.log(`\nFive strikes at the start of ${day.date}: fines ${struck.fines.join(', ')}; first offers at ${calm.offers.map((o) => o.t).join(', ')} s unpaused, ${struck.offers.map((o) => o.t).join(', ')} s after the strikes`);
check(struck.fines.join() === '0,25,50,100,100', 'the first licence strike is a warning, then fines escalate $25, $50, $100 and stay at $100');
check(struck.game.retrainings === 2 && struck.game.strikeFines.length === 5, 'the third and fourth fines each start a retraining module');
check(offerTimeline(day, fixed, 4, 3).game.retrainings === 0, 'a warning and two fines do not pause dispatch');
check(struck.pausedDeals === 3, 'no riders are dealt during the retraining module (only the three already waiting)');
check(JSON.stringify(struck.offers.map((o) => o.line)) === JSON.stringify(calm.offers.map((o) => o.line)), 'the retraining pause deals the same riders as an unpaused shift of the same day');
check(struck.offers.slice(3).every((o, i) => o.t - calm.offers[i + 3].t === 20), 'every later rider is dealt exactly the 20 s pause later');
struck.game.start(0, 0, { slot: day.slot, dispatch: day.dispatch(), chatter: day.chatter(), bountyRate: 1 });
check(struck.game.strikeFines.length === 0 && struck.game.retraining === 0, 'strikes reset with the next shift');

// 3. Every start place on the map deals riders, and every theme names real riders.
for (const s of DAILY_STARTS) {
  const place = places.find((p) => p.name === s.place);
  if (!place) { console.log(`skip start ${s.place}: not on this map`); continue; }
  const [x, , z] = node(place.node);
  const game = new FareGame(router, places);
  game.start(x, z);
  check(game.offers.length === 3, `start ${s.label} (${s.place}) deals ${game.offers.length} riders`);
}
const labels = new Set(SCENARIOS.map((s) => s.label));
const unknown = DAILY_THEMES.flatMap((t) => Object.keys(t.boost)).filter((label) => !labels.has(label));
check(!unknown.length, `every theme tilts riders that exist${unknown.length ? `; unknown: ${unknown.join(', ')}` : ''}`);

// 4. Handles.
const handles: [string, string | null][] = [
  ['  Ada  ', 'Ada'], ['night_owl-99', 'night_owl-99'], ['J. Doe', 'J. Doe'], ['a    b', 'a b'], ['x', null], ['', null],
  ['seventeen_chars__', null], ['emoji🚕', null], ['<script>', null], ['sh1t driver', null], ['ExactlySixteen16', 'ExactlySixteen16'],
];
for (const [input, want] of handles) {
  const got = checkHandle(input);
  const value = 'handle' in got ? got.handle : null;
  check(value === want, `handle ${JSON.stringify(input)} -> ${value === null ? `rejected (${'error' in got ? got.error : ''})` : JSON.stringify(value)}`);
}

// 5. The leaderboard client degrades to a message, never a throw the UI can't word.
const answer = (status: number, body: string) => async () => new Response(body, { status, headers: { 'content-type': 'application/json' } });
const cases: [string, () => Promise<Response>, string][] = [
  ['network down', async () => { throw new TypeError('fetch failed'); }, 'Leaderboard offline.'],
  ['no API (the SPA answers HTML)', async () => new Response('<!doctype html>', { status: 200 }), 'Leaderboard offline.'],
  ['rate limited', answer(429, '{"error":"slow down"}'), 'Too many submissions. Dispatch says breathe.'],
  ['handle rejected', answer(400, '{"error":"handle not allowed"}'), 'Rejected: handle not allowed'],
  ['filed', answer(200, '{"rank":3,"best":true}'), 'rank 3'],
];
const submission = { board: 'daily-2026-11-29', handle: 'Ada', score: 4210, seed: 'x', v: 'dev', session: 's', stats: { rides: 3, earnings: 70, clips: 9, crashes: 1, seconds: 260 } };
for (const [what, fetchStub, want] of cases) {
  globalThis.fetch = fetchStub;
  const got = await postScore(submission).then((r) => `rank ${r.rank}`, (e: unknown) => (e instanceof BoardError ? e.message : `unexpected ${String(e)}`));
  check(got === want, `score POST, ${what}: ${got}`);
}
globalThis.fetch = answer(200, '{"board":"daily-2026-11-29","entries":[{"rank":1,"handle":"Ada","score":4210,"at":0,"stats":{}}]}');
check((await fetchBoard('daily-2026-11-29', 10))[0]?.handle === 'Ada', 'leaderboard GET parses entries');

// 6. The Worker accepts exactly what the game files: a submission built the way src/main.ts builds it
// (board and seed from the day's shift) passes the Worker's own validation; another day's seed doesn't.
const filed = (shift: DailyShift) => ({
  board: shift.board, handle: 'Ada', score: 4210, seed: shift.seed, v: 'dev', session: crypto.randomUUID(),
  stats: { rides: 3, earnings: 70, clips: 9, crashes: 1, seconds: 260 },
});
const noonOf = (date: string) => Date.parse(`${date}T20:00:00Z`);
const accepted = parseSubmission(filed(day), noonOf(day.date));
check(typeof accepted !== 'string', `Worker accepts the game's daily submission${typeof accepted === 'string' ? `: ${accepted}` : ''}`);
const swapped = { ...filed(day), seed: dailyShift(addDays(day.date, -1), places, graph).seed };
check(parseSubmission(swapped, noonOf(day.date)) === 'seed does not match the board', "Worker refuses another day's seed");

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
