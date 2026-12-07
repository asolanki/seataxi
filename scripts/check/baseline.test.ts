// The gate's rules (scripts/check/baseline.ts): `pnpm test`.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { countsOver, downgrades, gate, newSites, type Counts, type GateFinding, type Site } from './baseline.ts';

const sites: Site[] = [
  { kind: 'step', severity: 'major', x: 100, z: 100 },
  { kind: 'obstruction', severity: 'severe', x: 500, z: 500 },
];
const at = (kind: string, severity: GateFinding['severity'], x: number, z: number): GateFinding => ({ kind, severity, x, z });

test('a site re-measured within the radius is known; one beyond it is new', () => {
  assert.deepEqual(newSites(sites, [at('step', 'major', 105, 103)], 8), []);
  assert.equal(newSites(sites, [at('step', 'major', 120, 100)], 8).length, 1);
});

test('a site of another kind, or worse than its baseline site, is new; a better one is not', () => {
  assert.equal(newSites(sites, [at('dip', 'major', 100, 100)], 8).length, 1);
  assert.equal(newSites(sites, [at('step', 'severe', 100, 100)], 8).length, 1);
  assert.deepEqual(newSites(sites, [at('step', 'minor', 100, 100)], 8), []);
});

test('a finding a worse baseline site absorbed is known once that site is fixed', () => {
  const absorbs = (site: Site, f: GateFinding) => site.severity === 'severe' && f.severity !== 'severe';
  assert.equal(newSites(sites, [at('step', 'major', 503, 500)], 8).length, 1);
  assert.deepEqual(newSites(sites, [at('step', 'major', 503, 500)], 8, absorbs), []);
});

test('the gate fails on a new site even when every count is within the baseline', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'gate-')), 'b.json');
  const kinds = ['step', 'obstruction'];
  const quiet = { kinds, radius: 8, line: () => '', mode: 'check' as const };
  writeFileSync(path, JSON.stringify({ counts: { step: { minor: 0, major: 1, severe: 0 }, obstruction: { minor: 0, major: 0, severe: 1 } }, findings: ['step major 100,100', 'obstruction severe 500,500'] }));
  const log = console.log;
  console.log = () => {};
  try {
    // The obstruction fixed and a step appearing elsewhere: counts fine, one new site.
    assert.equal(gate({ ...quiet, path, findings: [at('step', 'major', 900, 900)] }), 1);
    assert.equal(gate({ ...quiet, path, findings: [at('step', 'major', 101, 99)] }), 0);
    // A count above the baseline at known sites.
    assert.equal(gate({ ...quiet, path, findings: [at('step', 'major', 101, 99), at('step', 'major', 99, 101)] }), 1);
  } finally {
    console.log = log;
  }
});

test('--ratchet rewrites the baseline to a passing run, and leaves it alone on a failing one', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'gate-')), 'b.json');
  const base = JSON.stringify({ counts: { step: { minor: 0, major: 2, severe: 0 } }, findings: ['step major 100,100', 'step major 300,300'] });
  const run = (findings: GateFinding[]) => gate({ kinds: ['step'], radius: 8, line: () => '', mode: 'ratchet', path, findings });
  const log = console.log;
  console.log = () => {};
  try {
    writeFileSync(path, base);
    assert.equal(run([at('step', 'major', 100, 100), at('step', 'major', 900, 900)]), 1);
    assert.equal(readFileSync(path, 'utf8'), base);
    assert.equal(run([at('step', 'major', 102, 100)]), 0);
    const after = JSON.parse(readFileSync(path, 'utf8')) as { counts: { step: { major: number } }; findings: string[] };
    assert.equal(after.counts.step.major, 1);
    assert.deepEqual(after.findings, ['step major 102,100']);
  } finally {
    console.log = log;
  }
});

test('kinds a run does not measure keep their baseline counts and sites', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'gate-')), 'b.json');
  writeFileSync(path, JSON.stringify({ counts: { step: { minor: 0, major: 1, severe: 0 }, lidar: { minor: 2, major: 0, severe: 0 } }, findings: ['step major 100,100', 'lidar minor 5,5', 'lidar minor 9,9'] }));
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(gate({ kinds: ['step'], radius: 8, line: () => '', mode: 'ratchet', path, findings: [] }), 0);
    const after = JSON.parse(readFileSync(path, 'utf8')) as { counts: Record<string, { minor: number; major: number }>; findings: string[] };
    assert.equal(after.counts.step.major, 0);
    assert.equal(after.counts.lidar.minor, 2);
    assert.deepEqual(after.findings, ['lidar minor 5,5', 'lidar minor 9,9']);
  } finally {
    console.log = log;
  }
});

test('a group count may not rise, a group needs a baseline line, and the ratchet lowers groups', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'gate-')), 'b.json');
  writeFileSync(path, JSON.stringify({ counts: { step: { minor: 0, major: 1, severe: 0 } }, keyStreets: { 'Pike St': { major: 1, severe: 0 } }, findings: ['step major 100,100'] }));
  const run = (mode: 'check' | 'ratchet', counts: Record<string, { major: number; severe: number }>) =>
    gate({ kinds: ['step'], radius: 8, line: () => '', mode, path, findings: [at('step', 'major', 100, 100)], groups: { key: 'keyStreets', counts } });
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(run('check', { 'Pike St': { major: 1, severe: 1 } }), 1);
    assert.equal(run('check', { 'Pike St': { major: 1, severe: 0 }, 'Pine St': { major: 0, severe: 0 } }), 1);
    assert.equal(run('ratchet', { 'Pike St': { major: 0, severe: 0 } }), 0);
    const after = JSON.parse(readFileSync(path, 'utf8')) as { keyStreets: Record<string, { major: number }> };
    assert.equal(after.keyStreets['Pike St'].major, 0);
  } finally {
    console.log = log;
  }
});

test('a finding at a lower severity than its baseline site is a downgrade, not a new site', () => {
  const at500 = at('obstruction', 'major', 504, 497);
  assert.deepEqual(newSites(sites, [at500], 8), []);
  assert.deepEqual(downgrades(sites, [at500, at('step', 'major', 100, 100), at('obstruction', 'major', 520, 500)], 8), [at500]);
});

test('counts read from the worst severity down: a downgrade moves a count down a rank and passes', () => {
  const row = (minor: number, major: number, severe: number) => ({ minor, major, severe });
  const base: Counts = { 'on-sidewalk': row(0, 617, 100) };
  const none: Counts = { 'on-sidewalk': row(0, 0, 0) };
  // Three severe sites now major (and four more fixed): severe down, major up by exactly its downgrades.
  assert.deepEqual(countsOver(base, { 'on-sidewalk': row(0, 620, 93) }, { 'on-sidewalk': row(0, 3, 0) }).over, []);
  // The same counts with no downgrades: a severe fixed here does not pay for a major appearing there.
  assert.equal(countsOver(base, { 'on-sidewalk': row(0, 620, 93) }, none).over.length, 1);
  // Major and severe together above the baseline fails, downgrades or not.
  assert.equal(countsOver(base, { 'on-sidewalk': row(0, 619, 99) }, { 'on-sidewalk': row(0, 1, 0) }).over.length, 1);
  // A rise in severe fails even with fewer findings overall.
  assert.equal(countsOver(base, { 'on-sidewalk': row(0, 600, 101) }, none).over.length, 1);
});

test('the gate passes a downgrade and the ratchet lowers the baseline to it', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'gate-')), 'b.json');
  writeFileSync(path, JSON.stringify({ counts: { step: { minor: 0, major: 1, severe: 1 } }, findings: ['step major 100,100', 'step severe 300,300'] }));
  const run = (mode: 'check' | 'ratchet', findings: GateFinding[]) => gate({ kinds: ['step'], radius: 8, line: () => '', mode, path, findings });
  const log = console.log;
  console.log = () => {};
  try {
    // A second major beside the known one while the severe site is fixed: not a downgrade.
    assert.equal(run('check', [at('step', 'major', 100, 100), at('step', 'major', 106, 100)]), 1);
    assert.equal(run('ratchet', [at('step', 'major', 100, 100), at('step', 'major', 302, 300)]), 0);
    const after = JSON.parse(readFileSync(path, 'utf8')) as { counts: { step: { major: number; severe: number } }; findings: string[] };
    assert.deepEqual(after.counts.step, { minor: 0, major: 2, severe: 0 });
    // Downgraded, the site is major in the baseline now: severe there again is a new site.
    assert.equal(run('check', [at('step', 'major', 100, 100), at('step', 'severe', 302, 300)]), 1);
  } finally {
    console.log = log;
  }
});

test('a key street fails only when severe, or major and severe together, rise', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'gate-')), 'b.json');
  writeFileSync(path, JSON.stringify({ counts: { step: { minor: 0, major: 0, severe: 0 } }, keyStreets: { 'Aurora Ave N': { major: 1, severe: 8 } }, findings: [] }));
  const run = (major: number, severe: number) =>
    gate({ kinds: ['step'], radius: 8, line: () => '', mode: 'check', path, findings: [], groups: { key: 'keyStreets', counts: { 'Aurora Ave N': { major, severe } } } });
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(run(3, 5), 0);
    assert.equal(run(2, 7), 0);
    assert.equal(run(0, 9), 1);
    assert.equal(run(2, 8), 1);
  } finally {
    console.log = log;
  }
});
