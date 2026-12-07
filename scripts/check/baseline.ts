// The baseline gate shared by the headless map checks (scripts/check/*). A check reports findings,
// each with a kind, a severity and a place; its baseline file (scripts/check/<check>.baseline.json)
// holds the counts per kind and severity on main, one line per kind, and the findings themselves:
//
//   { "counts": { "step": { "minor": 12, "major": 3, "severe": 0 }, … }, "findings": ["step major 1404,1974", …] }
//
// The gate fails when any count rises above its baseline, printing the findings the baseline does
// not hold; a fix lowers the count by editing its line, or the whole file is rewritten with
// --write-baseline.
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

/**
 * Write the baseline, or check against it. `radius`: a finding within this many metres of a
 * baseline finding of the same kind and severity is not new. Returns the process exit code.
 */
export function gate<F extends GateFinding>(opts: {
  path: string;
  write: boolean;
  kinds: readonly string[];
  findings: readonly F[];
  radius: number;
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
  const known = base.findings.map((s) => {
    const [kind, severity, at] = s.split(' ');
    const [x, z] = at.split(',').map(Number);
    return { kind, severity, x, z };
  });
  const fresh = opts.findings.filter((f) => !known.some((b) => b.kind === f.kind && b.severity === f.severity && Math.hypot(b.x - f.x, b.z - f.z) <= opts.radius));
  if (fresh.length) {
    console.log(`\nnot in the baseline (${fresh.length}):`);
    for (const f of fresh) console.log(opts.line(f));
  }
  const over: string[] = [];
  const under: string[] = [];
  for (const [k, row] of Object.entries(counts)) {
    for (const s of SEVERITIES) {
      const was = base.counts[k]?.[s] ?? 0;
      if (row[s] > was) over.push(`${k} ${s} ${was} -> ${row[s]}`);
      else if (row[s] < was) under.push(`${k} ${s} ${was} -> ${row[s]}`);
    }
  }
  if (over.length) {
    console.log(`\nabove the baseline (${opts.path}): ${over.join('; ')}`);
    return 1;
  }
  console.log(`\nwithin the baseline (${opts.path})${under.length ? `; lower it: ${under.join('; ')}` : ''}`);
  return 0;
}
