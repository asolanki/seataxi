// CI's report of the map checks that don't gate (roads, traffic and world: scripts/check/README.md):
// each check's findings counted per kind and severity from its --json, against main's last run.
// Prints a markdown table (CI appends it to the job summary) and writes this run's counts to --out,
// which main's CI keeps for the next PR to compare with. Never fails on what it counts.
//
//   tsx scripts/check/report.ts --out counts.json [--main main/counts.json] roads=roads.json traffic=traffic.json …
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { countFindings, SEVERITIES, type Counts, type Severity } from './counts.ts';

const { values: args, positionals } = parseArgs({
  options: { out: { type: 'string' }, main: { type: 'string' } },
  allowPositionals: true,
});
type Findings = { kind: string; severity: Severity }[];
const now: Record<string, Counts> = {};
for (const p of positionals) {
  const [check, path] = p.split('=');
  if (!existsSync(path)) continue;
  const json = JSON.parse(readFileSync(path, 'utf8')) as Findings | { findings: Findings };
  now[check] = countFindings([], Array.isArray(json) ? json : json.findings);
}
const main = args.main && existsSync(args.main) ? (JSON.parse(readFileSync(args.main, 'utf8')) as Record<string, Counts>) : undefined;
if (args.out) writeFileSync(args.out, JSON.stringify(now, null, 1));

const cell = (n: number, was?: number) => (was === undefined || was === n ? String(n) : `${n} (${n > was ? '+' : ''}${n - was})`);
const out = [`### Map checks (report only; ${main ? "change against main's last run" : "no run of main's to compare with"})`, ''];
for (const [check, counts] of Object.entries(now)) {
  const base = main?.[check];
  const kinds = [...new Set([...Object.keys(counts), ...Object.keys(base ?? {})])].sort();
  const total = (c: Counts | undefined, s: Severity) => (c ? kinds.reduce((t, k) => t + (c[k]?.[s] ?? 0), 0) : undefined);
  out.push(`<details><summary>${check}:check ${SEVERITIES.map((s) => `${s} ${cell(total(counts, s)!, total(base, s))}`).join(', ')}</summary>`, '');
  out.push(`| kind | ${SEVERITIES.join(' | ')} |`, `|---|${SEVERITIES.map(() => '---:').join('|')}|`);
  for (const k of kinds) out.push(`| ${k} | ${SEVERITIES.map((s) => cell(counts[k]?.[s] ?? 0, base && (base[k]?.[s] ?? 0))).join(' | ')} |`);
  out.push('', '</details>', '');
}
console.log(out.join('\n'));
