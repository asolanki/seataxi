// roads:check's key streets: the ones a driver crosses town on and notices first, and CI's one road
// gate. Each one's major and severe sites are recorded in keystreets.baseline.json; with --key-streets
// roads:check fails when a street's severe count, or its major and severe together, rises above its
// line (a severe site now major passes). A PR that improves a street lowers its line
// (--write-key-streets) so the gain stays. The target is zero. A site belongs to the road its worst
// finding is on (roads.ts merges findings into sites), matched by OSM name; unnamed ramps belong to
// no street.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

export const KEY_STREETS: readonly { name: string; roads: RegExp; why?: string }[] = [
  { name: 'Pike St', roads: /^(E )?Pike St$/ },
  { name: 'Pine St', roads: /^(E )?Pine St$/ },
  { name: 'Broadway', roads: /^Broadway( E)?$/ },
  { name: 'Madison St', roads: /^(E )?Madison St$/ },
  { name: 'Denny Way', roads: /^(E )?Denny Way$/ },
  { name: 'Aurora Ave N', roads: /^Aurora Ave N$/ },
  { name: 'I-5', roads: /^I[- ]5( Express( Lanes)?)?$/ },
  { name: 'I-90', roads: /^I[- ]90( [EW])?$/, why: "the other freeway into downtown: the floating bridge, the lid and the ramps onto I-5" },
  { name: 'Mercer St', roads: /^Mercer St$/, why: "I-5's exit into South Lake Union and Seattle Center, under Aurora and Dexter" },
  { name: 'Alaskan Way', roads: /^Alaskan Way( S)?$/, why: "the waterfront: downtown's west edge, past the pier decks and the tunnel portal" },
];

export const KEY_STREETS_BASELINE = 'scripts/check/keystreets.baseline.json';

export type KeyCounts = Record<string, { major: number; severe: number }>;

/**
 * Print each key street's major and severe sites against its line (also to the job summary), and
 * with `mode` gate them ('check', returns the exit code) or rewrite the file ('write').
 */
export function keyStreetsReport(counts: KeyCounts, mode?: 'check' | 'write'): number {
  const base = JSON.parse(readFileSync(KEY_STREETS_BASELINE, 'utf8')) as KeyCounts;
  const worse: string[] = [];
  const better: string[] = [];
  const rows = Object.entries(counts).map(([name, row]) => {
    const was = base[name];
    if (!was) worse.push(`${name}: no line in ${KEY_STREETS_BASELINE}`);
    else if (row.severe > was.severe || row.major + row.severe > was.major + was.severe) worse.push(`${name} ${was.major}/${was.severe} -> ${row.major}/${row.severe}`);
    else if (row.major !== was.major || row.severe !== was.severe) better.push(`${name} ${was.major}/${was.severe} -> ${row.major}/${row.severe}`);
    return { name, row, was: was ? `${was.major}/${was.severe}` : '-' };
  });
  console.log(`\nkey streets (major/severe sites; severe and major+severe never above ${KEY_STREETS_BASELINE}, target 0/0):`);
  console.log(`${'street'.padEnd(14)}${'major'.padStart(7)}${'severe'.padStart(8)}${'baseline'.padStart(10)}`);
  for (const k of rows) console.log(`${k.name.padEnd(14)}${String(k.row.major).padStart(7)}${String(k.row.severe).padStart(8)}${k.was.padStart(10)}`);
  let verdict = '';
  if (mode === 'write') {
    writeFileSync(KEY_STREETS_BASELINE, `{\n${Object.entries(counts).map(([g, r]) => `  ${JSON.stringify(g)}: { "major": ${r.major}, "severe": ${r.severe} }`).join(',\n')}\n}\n`);
    verdict = `wrote ${KEY_STREETS_BASELINE}`;
  } else if (mode === 'check' && worse.length) {
    verdict = `KEY STREETS WORSE (major/severe): ${worse.join('; ')}. Fix them before merging.`;
  } else if (better.length) {
    verdict = `key streets better: ${better.join('; ')}. Lower ${KEY_STREETS_BASELINE} in this PR (roads:check --write-key-streets) to keep it.`;
  }
  if (verdict) console.log(`\n${verdict}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Key streets (roads:check major/severe sites, target 0/0)\n\n| street | major | severe | baseline |\n|---|---:|---:|---:|\n${rows.map((k) => `| ${k.name} | ${k.row.major} | ${k.row.severe} | ${k.was} |`).join('\n')}\n\n${verdict && `**${verdict}**\n\n`}`);
  }
  return mode === 'check' && worse.length ? 1 : 0;
}
