/**
 * A small handle filter for the leaderboards: obscenities and slurs, matched after undoing the usual
 * disguises (case, leetspeak, separators, stretched letters). Long roots match anywhere in the
 * handle; short ones only as a whole word, so "Classic_Cab" and "Scunthorpe" stay legal.
 */
const ANYWHERE = [
  'fuck', 'fuk', 'shit', 'cunt', 'bitch', 'dick', 'cock', 'pussy', 'penis', 'vagina', 'whore', 'slut',
  'nigger', 'nigga', 'faggot', 'retard', 'tranny', 'kike', 'chink', 'wetback', 'beaner',
  'rapist', 'nazi', 'hitler', 'porn', 'dildo', 'jizz', 'twat', 'wank', 'bollock',
  'asshole', 'motherf', 'pedophile', 'molest',
];
/** Too short or too common inside innocent words to match anywhere. */
const WHOLE_WORD = ['ass', 'fag', 'tit', 'tits', 'coon', 'gook', 'homo', 'sex', 'nig', 'hoe', 'jap', 'kkk', 'cum', 'anal', 'rape', 'spic', 'pedo'];
/** Innocent words that contain a root above. */
const ALLOWED = ['scunthorpe', 'cocktail', 'cockpit', 'cockatoo', 'cockroach', 'peacock', 'hancock', 'dickens', 'therapist', 'shitake', 'shiitake'];

const LEET: Record<string, string> = { '0': 'o', '1': 'i', '!': 'i', '|': 'i', '3': 'e', '4': 'a', '@': 'a', '5': 's', $: 's', '7': 't', '8': 'b', '9': 'g', '+': 't' };

/** A root with each letter stretchable ("fuck" also matches "fuuuck"). */
const stretchy = (word: string) => [...word].map((c) => `${c}+`).join('');
const ANYWHERE_RE = new RegExp(ANYWHERE.map(stretchy).join('|'));
const WHOLE_RE = new RegExp(`^(?:${WHOLE_WORD.map(stretchy).join('|')})$`);

export function isProfane(handle: string): boolean {
  const text = [...handle.toLowerCase()].map((c) => LEET[c] ?? c).join('');
  let joined = text.replace(/[^a-z]/g, '');
  for (const ok of ALLOWED) joined = joined.replaceAll(ok, '');
  if (ANYWHERE_RE.test(joined)) return true;
  return text.split(/[^a-z]+/).some((w) => WHOLE_RE.test(w));
}
