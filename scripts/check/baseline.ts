// The baseline gate shared by the headless map checks (scripts/check/*). A check reports findings,
// each with a kind, a severity and a place; its baseline file (scripts/check/<check>.baseline.json)
// holds the counts per kind and severity on main, one line per kind, and the finding sites themselves:
//
//   { "counts": { "step": { "minor": 12, "major": 3, "severe": 0 }, … }, "findings": ["step major 1404,1974", …] }
//
// The gate fails on either of:
// - a new site: a finding with no baseline site of the same kind and the same or a worse severity
//   within `radius` m (nor, where the check merges nearby findings into one site, a baseline site
//   that would have absorbed it: see `absorbs`). One fix can no longer hide one new defect.
// - a count above its baseline's.
// A fix lowers a count by editing its line, or the whole file is rewritten with --write-baseline
// (a PR that changes a check itself rewrites its baseline this way, and says so).
import { readFileSync, writeFileSync } from 'node:fs';

export const SEVERITIES = ['minor', 'major', 'severe'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** What the gate needs of a finding; checks add their own fields. */
export interface GateFinding {
  kind: string;
  severity: Severity;
  x: number;
  z: number;
}

/** A finding site as the baseline file holds it. */
export type Site = Omit<GateFinding, 'severity'> & { severity: string };

export type Counts = Record<string, Record<Severity, number>>;

export function countFindings(kinds: readonly string[], findings: readonly GateFinding[]): Counts {
  const counts: Counts = {};
  for (const k of kinds) counts[k] = { minor: 0, major: 0, severe: 0 };
  for (const f of findings) counts[f.kind][f.severity]++;
  return counts;
}

export function printCounts(counts: Counts) {
  console.log(`${'kind'.padEnd(14)}${SEVERITIES.map((s) => s.padStart(8)).join('')}`);
  for (const [k, row] of Object.entries(counts)) console.log(`${k.padEnd(14)}${SEVERITIES.map((s) => String(row[s]).padStart(8)).join('')}`);
}

const tag = (f: GateFinding) => `${f.kind} ${f.severity} ${Math.round(f.x)},${Math.round(f.z)}`;
const rank = (s: string) => SEVERITIES.indexOf(s as Severity);

/** The findings not in the baseline's sites (see the header). */
export function newSites<F extends GateFinding>(sites: readonly Site[], findings: readonly F[], radius: number, absorbs?: (site: Site, f: F) => boolean): F[] {
  return findings.filter((f) => !sites.some((b) =>
    Math.hypot(b.x - f.x, b.z - f.z) <= radius && ((b.kind === f.kind && rank(b.severity) >= rank(f.severity)) || absorbs?.(b, f))));
}

/**
 * Write the baseline, or check against it. `radius`: a finding within this many metres of a
 * baseline site of the same kind and the same or a worse severity is that site. `absorbs`: for a
 * check that merges the findings near a worse one into one site, whether a baseline site would have
 * taken this finding in (a fix there uncovers it; it was in the baseline all along). Returns the
 * process exit code.
 */
export function gate<F extends GateFinding>(opts: {
  path: string;
  write: boolean;
  kinds: readonly string[];
  findings: readonly F[];
  radius: number;
  absorbs?: (site: Site, f: F) => boolean;
  line: (f: F) => string;
}): number {
  const counts = countFindings(opts.kinds, opts.findings);
  if (opts.write) {
    const rows = Object.entries(counts).map(([k, row]) => `    "${k}": { ${SEVERITIES.map((s) => `"${s}": ${row[s]}`).join(', ')} }`);
    const tags = opts.findings.map((f) => `    "${tag(f)}"`);
    writeFileSync(opts.path, `{\n  "counts": {\n${rows.join(',\n')}\n  },\n  "findings": [\n${tags.join(',\n')}\n  ]\n}\n`);
    console.log(`\nwrote ${opts.path}`);
    return 0;
  }
  const base = JSON.parse(readFileSync(opts.path, 'utf8')) as { counts: Counts; findings: string[] };
  const sites: Site[] = base.findings.map((s) => {
    const [kind, severity, at] = s.split(' ');
    const [x, z] = at.split(',').map(Number);
    return { kind, severity, x, z };
  });
  const fresh = newSites(sites, opts.findings, opts.radius, opts.absorbs);
  const over: string[] = [];
  const under: string[] = [];
  for (const [k, row] of Object.entries(counts)) {
    for (const s of SEVERITIES) {
      const was = base.counts[k]?.[s] ?? 0;
      if (row[s] > was) over.push(`${k} ${s} ${was} -> ${row[s]}`);
      else if (row[s] < was) under.push(`${k} ${s} ${was} -> ${row[s]}`);
    }
  }
  if (fresh.length) {
    console.log(`\nNEW SITES, not in the baseline (${opts.path}; same kind, same or worse severity, within ${opts.radius} m): ${fresh.length}`);
    for (const f of fresh) console.log(opts.line(f));
  }
  if (over.length) console.log(`\nABOVE THE BASELINE (${opts.path}): ${over.join('; ')}`);
  if (fresh.length || over.length) {
    console.log('\nFix them, or (a PR that changes the check itself) rewrite the baseline with --write-baseline and say why.');
    return 1;
  }
  console.log(`\nwithin the baseline (${opts.path}): no new sites${under.length ? `; lower it: ${under.join('; ')}` : ''}`);
  return 0;
}
