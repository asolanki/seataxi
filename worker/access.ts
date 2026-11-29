/**
 * Cloudflare Access JWT verification. Access sits in front of /dash and /api/dash on the production
 * hostname and forwards a signed token in `Cf-Access-Jwt-Assertion`; checking it here means the
 * dashboard stays closed if the Access application is ever deleted, misconfigured, or bypassed
 * (workers.dev and preview URLs never pass through Access at all).
 *
 * https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/
 */

interface Jwk { kid: string; kty: string; n: string; e: string; alg?: string }

let keyCache: { team: string; fetched: number; keys: Map<string, CryptoKey> } | null = null;
const KEY_TTL_MS = 60 * 60 * 1000;

const b64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (c) => c.charCodeAt(0));

async function signingKeys(team: string, refresh: boolean): Promise<Map<string, CryptoKey>> {
  if (!refresh && keyCache && keyCache.team === team && Date.now() - keyCache.fetched < KEY_TTL_MS) return keyCache.keys;
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs: HTTP ${res.status}`);
  const { keys } = (await res.json()) as { keys: Jwk[] };
  const map = new Map<string, CryptoKey>();
  for (const k of keys) {
    if (k.kty !== 'RSA') continue;
    map.set(k.kid, await crypto.subtle.importKey('jwk', { kty: 'RSA', n: k.n, e: k.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
  }
  keyCache = { team, fetched: Date.now(), keys: map };
  return map;
}

export interface AccessIdentity { email: string }

/**
 * The identity in a valid Access token for this application, or the reason there isn't one.
 * `team` is the Zero Trust team domain (e.g. `seataxi.cloudflareaccess.com`), `aud` the
 * application's Audience (AUD) tag.
 */
export async function verifyAccess(request: Request, team: string, aud: string): Promise<AccessIdentity | string> {
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token) return 'no Access token';
  const parts = token.split('.');
  if (parts.length !== 3) return 'malformed token';
  let header: { kid?: string; alg?: string };
  let claims: { aud?: string | string[]; iss?: string; exp?: number; nbf?: number; email?: string };
  try {
    header = JSON.parse(new TextDecoder().decode(b64url(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(b64url(parts[1])));
  } catch {
    return 'malformed token';
  }
  if (header.alg !== 'RS256' || !header.kid) return 'unexpected token algorithm';
  let key = (await signingKeys(team, false)).get(header.kid);
  if (!key) key = (await signingKeys(team, true)).get(header.kid); // keys rotate: refetch once
  if (!key) return 'unknown signing key';
  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(parts[2]), signed))) return 'bad signature';
  const now = Date.now() / 1000;
  if (typeof claims.exp !== 'number' || claims.exp < now) return 'token expired';
  if (typeof claims.nbf === 'number' && claims.nbf > now + 60) return 'token not yet valid';
  if (claims.iss !== `https://${team}`) return 'wrong issuer';
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.includes(aud)) return 'wrong audience';
  if (typeof claims.email !== 'string') return 'no email in token';
  return { email: claims.email };
}
