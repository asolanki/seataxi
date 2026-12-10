// Findings counted per kind and severity, shared by the headless map checks (scripts/check/*).
// They report; only roads:check's key streets (keystreets.ts) and budgets:check's first drive gate CI.

export const SEVERITIES = ['minor', 'major', 'severe'] as const;
export type Severity = (typeof SEVERITIES)[number];

export type Counts = Record<string, Record<Severity, number>>;

export function countFindings(kinds: readonly string[], findings: readonly { kind: string; severity: Severity }[]): Counts {
  const counts: Counts = {};
  for (const k of kinds) counts[k] = { minor: 0, major: 0, severe: 0 };
  for (const f of findings) (counts[f.kind] ??= { minor: 0, major: 0, severe: 0 })[f.severity]++;
  return counts;
}

export function printCounts(counts: Counts) {
  console.log(`${'kind'.padEnd(14)}${SEVERITIES.map((s) => s.padStart(8)).join('')}`);
  for (const [k, row] of Object.entries(counts)) console.log(`${k.padEnd(14)}${SEVERITIES.map((s) => String(row[s]).padStart(8)).join('')}`);
}
