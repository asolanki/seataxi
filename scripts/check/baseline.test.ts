// The gate's rules (scripts/check/baseline.ts): `pnpm test`.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gate, newSites, type GateFinding, type Site } from './baseline.ts';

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
  const quiet = { kinds, radius: 8, line: () => '' };
  writeFileSync(path, JSON.stringify({ counts: { step: { minor: 0, major: 1, severe: 0 }, obstruction: { minor: 0, major: 0, severe: 1 } }, findings: ['step major 100,100', 'obstruction severe 500,500'] }));
  const log = console.log;
  console.log = () => {};
  try {
    // The obstruction fixed and a step appearing elsewhere: counts fine, one new site.
    assert.equal(gate({ ...quiet, path, write: false, findings: [at('step', 'major', 900, 900)] }), 1);
    assert.equal(gate({ ...quiet, path, write: false, findings: [at('step', 'major', 101, 99)] }), 0);
    // A count above the baseline at known sites.
    assert.equal(gate({ ...quiet, path, write: false, findings: [at('step', 'major', 101, 99), at('step', 'major', 99, 101)] }), 1);
  } finally {
    console.log = log;
  }
});
