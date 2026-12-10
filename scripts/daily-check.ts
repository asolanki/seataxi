// Headless checks for the daily shift: variety across days, determinism of a replayed shift,
// every start place dealing riders, the leaderboard handle rules and the API client's failure
// modes. Needs the built map (public/map: map.json, map.bin and districts/, plain or .gz). Run: pnpm check:daily
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import type { CarTelemetry } from '../src/car.ts';
import { addDays, BoardError, checkHandle, dailyShift, fetchBoard, postScore, seattleDate, type DailyShift } from '../src/daily.ts';
import { FareGame } from '../src/fares.ts';
import { DAILY_THEMES, SLOTS } from '../src/lore.ts';
import { STARTS } from '../src/starts.ts';
import { Router, type Place } from '../src/routing.ts';
import { decodeBackbone, type DistrictsMeta, type RouteMeta } from '../src/districts.ts';
import { decodeDistrict } from '../src/tables.ts';
import { parseSubmission } from '../worker/submission.ts';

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
// (ride lengths come from the backbone alone, a joined map's deferred cliques included), and
// every start place's streets are in.
const router = new Router(decodeBackbone(meta, read('public/map/map.bin'), meta.route.deferred ? read('public/map/areas.bin') : undefined));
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
  airTime: 0, wheelSpin: 0, scrape: 0, landings: 0, landSpeed: 0, landAt: { x: 0, y: 0, z: 0 }, landIn: 0,
};

function dailyGame(day: DailyShift, x: number, z: number) {
  const game = new FareGame(router, places);
  game.start(x, z, { slot: day.slot, dispatch: day.dispatch(), chatter: day.chatter(), boost: day.boost, bountyRate: 1, heading: [Math.sin(day.start.yaw), Math.cos(day.start.yaw)] });
  return game;
}

const offerLine = (o: FareGame['offers'][number]) =>
  `${o.name} (${o.rider.who}) ${o.place.name} -> ${o.dest.name} ${o.tier} $${o.fare.toFixed(2)}`;

/** The first `n` riders waiting around a fixed spot at the start of the shift. */
function firstOffers(day: DailyShift, at: Place, n: number): string[] {
  const [x, , z] = node(at.node);
  return dailyGame(day, x, z).offers.slice(0, n).map(offerLine);
}

/** A scripted shift: always take the focused rider, drive straight to them and on to their stop. */
function scriptedShift(day: DailyShift, rides: number) {
  const { x, z } = day.start;
  const game = dailyGame(day, x, z);
  const log: string[] = [];
  const at = (p: Place, seconds: number) => {
    const [px, py, pz] = node(p.node);
    for (let t = 0; t < seconds; t += 0.25) game.update(0.25, px, py, pz, idle);
  };
  for (let i = 0; i < rides && (game.phase === 'pickup' || game.phase === 'dropoff'); i++) {
    // A rider waiting where the last one got out is already aboard.
    if (game.phase === 'pickup') {
      log.push(`offers: ${game.offers.map(offerLine).join(' | ')}`);
      const offer = game.focused ?? game.offers[0];
      if (!offer) break;
      at(offer.place, 6 + i);
    }
    if (game.phase !== 'dropoff') break;
    log.push(`picked up ${game.rider}, heading to ${game.target?.name}`);
    at(game.target!, 20 + 3 * i);
    if (game.lastRide) log.push(`dropped: $${game.lastRide.yours.toFixed(2)} ${game.lastRide.grade} ${game.lastRide.stars}* · said "${game.speech.text}"`);
  }
  log.push(`earnings $${game.earnings.toFixed(2)} after ${game.completed} rides`);
  return log;
}

// 1. Variety: two weeks around today.
const today = seattleDate();
console.log(`\nSeattle today: ${today}\n`);
const fixed = places.find((p) => p.name === 'Westlake Center')!;
const days = Array.from({ length: 14 }, (_, i) => dailyShift(addDays(today, i - 1)));
for (const day of days) {
  console.log(`${day.date}${day.date === today ? ' (today)' : ''} · start ${day.start.name} · slot ${day.slot.id} · ${day.weather.label}`);
  console.log(`  theme: ${day.theme.line}`);
  for (const line of firstOffers(day, fixed, 5)) console.log(`    ${line}`);
}
const distinct = (f: (d: DailyShift) => string) => new Set(days.map(f)).size;
console.log();
// Any 14 days hold at least one whole run of the start rota, so every start comes up.
check(distinct((d) => d.start.name) === STARTS.length, `start places vary: ${distinct((d) => d.start.name)} of ${STARTS.length} starts over 14 days`);
check(days.every((d, i) => !i || d.start.name !== days[i - 1].start.name), 'no two days in a row start in the same place');
check(distinct((d) => d.slot.id) === SLOTS.length, `slots vary: ${distinct((d) => d.slot.id)}`);
check(days.every((d, i) => !i || d.slot.id !== days[i - 1].slot.id), 'no two days in a row in the same slot');
check(distinct((d) => d.weather.label) >= 3, `weather varies: ${distinct((d) => d.weather.label)}`);
check(distinct((d) => d.theme.line) >= 5, `themes vary: ${distinct((d) => d.theme.line)}`);
check(distinct((d) => firstOffers(d, fixed, 3).join()) === 14, 'every day deals different riders at the same spot');

// 2. Determinism: same day, same driving, same shift; a different day differs.
const day = days[1];
const a = scriptedShift(day, 6), b = scriptedShift(dailyShift(day.date), 6);
console.log(`\nScripted replay of ${day.date} (${day.start.name}):`);
for (const line of a) console.log(`  ${line}`);
check(JSON.stringify(a) === JSON.stringify(b), 'replaying the same day with the same inputs gives an identical offer and ride sequence');
check(a.filter((l) => l.startsWith('dropped')).length >= 3, 'the scripted replay completes rides');
check(JSON.stringify(scriptedShift(days[2], 6)) !== JSON.stringify(a), 'the next day plays differently');
check(stringifyFirst(day) === stringifyFirst(day), 'offers from a fixed spot are stable across calls');
function stringifyFirst(d: DailyShift) { return firstOffers(d, fixed, 5).join('\n'); }

// 2b. Licence strikes: escalating fines; the retraining module sends the waiting riders away until
// it ends; ploughing through one crowd is one strike.
function struckGame(d: DailyShift, at: Place, strikes: number) {
  const [x, y, z] = node(at.node);
  const game = dailyGame(d, x, z);
  const fines = Array.from({ length: strikes }, () => {
    const fine = game.incident('pedestrian', 'crosswalk', 1);
    for (let t = 0; t < 5; t++) game.update(1, x, y, z, idle);
    return fine;
  });
  const during = game.offers.length;
  for (let t = 0; t < 21; t++) game.update(1, x, y, z, idle);
  return { game, fines, during, after: game.offers.length };
}
const struck = struckGame(day, fixed, 5);
console.log(`\nFive strikes at the start of ${day.date}: fines ${struck.fines.join(', ')}; riders waiting ${struck.during} during the module, ${struck.after} after`);
check(struck.fines.join() === '0,25,50,100,100', 'the first licence strike is a warning, then fines escalate $25, $50, $100 and stay at $100');
check(struck.game.retrainings === 2 && struck.game.strikeFines.length === 5, 'the third and fourth fines each start a retraining module');
check(struckGame(day, fixed, 3).game.retrainings === 0, 'a warning and two fines do not pause dispatch');
check(struck.during === 0 && struck.after > 0, 'no riders wait during the retraining module; they are back when it ends');
struck.game.start(0, 0, { slot: day.slot, dispatch: day.dispatch(), chatter: day.chatter(), bountyRate: 1 });
check(struck.game.strikeFines.length === 0 && struck.game.retraining === 0, 'strikes reset with the next shift');
{
  const [x, y, z] = node(fixed.node);
  const game = dailyGame(day, x, z);
  for (let i = 0; i < 12; i++) { game.incident('pedestrian', 'sidewalk', 1); game.update(0.5, x, y, z, idle); }
  const crowd = game.strikeFines.length;
  for (let t = 0; t < 5; t++) game.update(1, x, y, z, idle);
  game.incident('pedestrian', 'crosswalk', 1);
  check(crowd === 1 && game.strikeFines.length === 2 && game.earnings === -25,
    `a dozen people jumping clear in 6 s is one strike (got ${crowd}); the next, after 5 s without one, is the second ($${game.earnings})`);
}

// 3. Every start (the picker's six; the daily draws from them) deals riders around the taxi; the nearest by
// road is a short ride and the one the route leads to.
for (const s of STARTS) {
  const { x, z, yaw } = s;
  const game = new FareGame(router, places);
  game.start(x, z, { heading: [Math.sin(yaw), Math.cos(yaw)] });
  const from = router.nearest(x, z);
  const road = game.offers.map((o) => router.distance(router.route(from, o.place.node)));
  const nearest = game.offers[road.indexOf(Math.min(...road))];
  check(game.offers.length === 5 && Math.min(...road) < 200 && (nearest.tier === 'red' || nearest.tier === 'orange') && game.focused === nearest,
    `start ${s.name}: ${game.offers.length} riders; nearest ${Math.round(Math.min(...road))} m by road, ${nearest.tier}, ${game.focused === nearest ? 'leads' : 'NOT the route'}; ${game.offers.map((o) => o.tier).join(' ')}`);
  // The route to them sets off the way the taxi faces: no U-turn off the start.
  const [r0, r1] = game.route.slice(0, 2).map((n) => node(n));
  const off = ((r1[0] - r0[0]) * Math.sin(yaw) + (r1[2] - r0[2]) * Math.cos(yaw)) / (Math.hypot(r1[0] - r0[0], r1[2] - r0[2]) || 1);
  check(off > -0.5, `start ${s.name}: the route to ${game.focused?.place.name} sets off ahead of the taxi (${off.toFixed(2)})`);
  // Rolled in along the route to them and stopped, the ride's route goes on: no U-turn on the spot.
  const [a, b] = game.route.slice(-2).map((n) => node(n));
  game.update(0.1, a[0], a[1], a[2], idle);
  for (let i = 0; i < 10 && game.phase === 'pickup'; i++) game.update(0.1, b[0], b[1], b[2], idle);
  const [c, d] = game.route.slice(0, 2).map((n) => node(n));
  const on = ((d[0] - c[0]) * (b[0] - a[0]) + (d[2] - c[2]) * (b[2] - a[2])) / ((Math.hypot(b[0] - a[0], b[2] - a[2]) * Math.hypot(d[0] - c[0], d[2] - c[2])) || 1);
  check(game.phase === 'dropoff' && on > -0.5,
    `start ${s.name}: picked up, the ride to ${game.target?.name} (${Math.round(router.distance(game.route))} m) goes on from the pickup (${on.toFixed(2)})`);
}
// Every theme names places on the map (the ordinary day names none).
const named = new Set(places.map((p) => p.name));
const empty = DAILY_THEMES.filter((t) => t.to.length && !t.to.some((name) => named.has(name)));
check(!empty.length, `every theme names a place on the map${empty.length ? `; none for: ${empty.map((t) => t.line).join(' | ')}` : ''}`);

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
const swapped = { ...filed(day), seed: dailyShift(addDays(day.date, -1)).seed };
check(parseSubmission(swapped, noonOf(day.date)) === 'seed does not match the board', "Worker refuses another day's seed");

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
