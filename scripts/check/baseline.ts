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
// A PR that changes a check itself rewrites its baseline with --write-baseline, and says so. On main
// CI runs the gate with --ratchet: when it passes and the run differs from the baseline (counts
// lower, or sites re-measured), it rewrites the file and CI commits it to main (.github/workflows/
// ci.yml, job `ratchet`), so counts only go down and no PR edits a baseline to lower it.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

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

/** Major and severe sites per named group (roads:check's key streets), each gated on its own. */
export type GroupCounts = Record<string, { major: number; severe: number }>;

interface Baseline {
  counts: Counts;
  findings: string[];
  groups?: GroupCounts;
}

/**
 * The baseline file for this run, one line per kind, per group and per site. Kinds the run did not
 * measure (world:check without the lidar records, or --only) keep their counts and sites from `carry`.
 */
function baselineOf(kinds: readonly string[], findings: readonly GateFinding[], groups: GroupCounts | undefined, carry?: Baseline): Baseline {
  const counts = countFindings(kinds, findings);
  const tags = findings.map(tag);
  for (const [k, row] of Object.entries(carry?.counts ?? {})) {
    if (kinds.includes(k)) continue;
    counts[k] = row;
    tags.push(...carry!.findings.filter((t) => t.startsWith(`${k} `)));
  }
  return { counts, findings: tags, groups };
}

function serialize(b: Baseline, groupsKey?: string) {
  const rows = Object.entries(b.counts).map(([k, row]) => `    "${k}": { ${SEVERITIES.map((s) => `"${s}": ${row[s]}`).join(', ')} }`);
  const groups = b.groups && groupsKey
    ? `  "${groupsKey}": {\n${Object.entries(b.groups).map(([g, row]) => `    ${JSON.stringify(g)}: { "major": ${row.major}, "severe": ${row.severe} }`).join(',\n')}\n  },\n`
    : '';
  return `{\n  "counts": {\n${rows.join(',\n')}\n  },\n${groups}  "findings": [\n${b.findings.map((t) => `    "${t}"`).join(',\n')}\n  ]\n}\n`;
}

/** Same counts, group counts and sites, in any order. */
const sameBaseline = (a: Baseline, b: Baseline) =>
  JSON.stringify(Object.entries(a.counts).sort()) === JSON.stringify(Object.entries(b.counts).sort())
  && JSON.stringify(Object.entries(a.groups ?? {}).sort()) === JSON.stringify(Object.entries(b.groups ?? {}).sort())
  && JSON.stringify([...a.findings].sort()) === JSON.stringify([...b.findings].sort());

/** The group counts of a baseline file (`key` names them in it), if it has any. */
export function baselineGroups(path: string, key: string): GroupCounts | undefined {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, GroupCounts | undefined>)[key] : undefined;
}

/**
 * Check against the baseline (`check`), write it (`write`), or check and, when the gate passes and
 * this run differs, rewrite it (`ratchet`). `radius`: a finding within this many metres of a
 * baseline site of the same kind and the same or a worse severity is that site. `absorbs`: for a
 * check that merges the findings near a worse one into one site, whether a baseline site would have
 * taken this finding in (a fix there uncovers it; it was in the baseline all along). `groups`: major
 * and severe counts per group, stored under `key`; none may rise, and a group the baseline has no
 * line for fails until one is written. Returns the process exit code.
 */
export function gate<F extends GateFinding>(opts: {
  path: string;
  mode: 'check' | 'write' | 'ratchet';
  kinds: readonly string[];
  findings: readonly F[];
  radius: number;
  absorbs?: (site: Site, f: F) => boolean;
  groups?: { key: string; counts: GroupCounts };
  line: (f: F) => string;
}): number {
  const counts = countFindings(opts.kinds, opts.findings);
  const raw = existsSync(opts.path) ? (JSON.parse(readFileSync(opts.path, 'utf8')) as Baseline & Record<string, GroupCounts>) : undefined;
  const base = raw && { counts: raw.counts, findings: raw.findings, groups: opts.groups && raw[opts.groups.key] };
  const next = baselineOf(opts.kinds, opts.findings, opts.groups?.counts, base);
  if (opts.mode === 'write') {
    writeFileSync(opts.path, serialize(next, opts.groups?.key));
    console.log(`\nwrote ${opts.path}`);
    return 0;
  }
  if (!base) throw new Error(`no baseline at ${opts.path}: write one with --write-baseline`);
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
  const groupsOver: string[] = [];
  for (const [g, row] of Object.entries(opts.groups?.counts ?? {})) {
    const was = base.groups?.[g];
    if (!was) groupsOver.push(`${g}: no line in the baseline (major ${row.major}, severe ${row.severe})`);
    for (const s of ['major', 'severe'] as const) {
      if (was && row[s] > was[s]) groupsOver.push(`${g} ${s} ${was[s]} -> ${row[s]}`);
      else if (was && row[s] < was[s]) under.push(`${g} ${s} ${was[s]} -> ${row[s]}`);
    }
  }
  if (fresh.length) {
    console.log(`\nNEW SITES, not in the baseline (${opts.path}; same kind, same or worse severity, within ${opts.radius} m): ${fresh.length}`);
    for (const f of fresh) console.log(opts.line(f));
  }
  if (over.length) console.log(`\nABOVE THE BASELINE (${opts.path}): ${over.join('; ')}`);
  if (groupsOver.length) console.log(`\nABOVE THE BASELINE (${opts.path}, ${opts.groups!.key}): ${groupsOver.join('; ')}`);
  if (fresh.length || over.length || groupsOver.length) {
    console.log('\nFix them, or (a PR that changes the check itself) rewrite the baseline with --write-baseline and say why.');
    return 1;
  }
  const lower = under.length ? `; lower: ${under.join('; ')}` : '';
  if (opts.mode === 'ratchet' && !sameBaseline(base, next)) {
    writeFileSync(opts.path, serialize(next, opts.groups?.key));
    console.log(`\nwithin the baseline (${opts.path}): no new sites${lower}; ratcheted it to this run`);
  } else console.log(`\nwithin the baseline (${opts.path}): no new sites${lower}${lower && opts.mode === 'check' ? ' (main\'s CI lowers it after the merge)' : ''}`);
  return 0;
}
