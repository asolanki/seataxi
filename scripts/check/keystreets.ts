// roads:check's key streets: the ones a driver crosses town on and notices first. Each one's major
// and severe sites are recorded in roads.baseline.json ("keyStreets") and gated on their own: neither
// the severe count nor major and severe together may rise (a severe site now major is a downgrade,
// not a rise), and main's CI ratchets them down (scripts/check/baseline.ts). The target is zero.
// A site belongs to the road its worst finding is on (roads.ts merges findings into sites), matched
// by OSM name; unnamed ramps belong to no street.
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
