/**
 * The dashboard's password gate. The owner signs in with DASH_PASSWORD (a Worker secret) and gets a
 * signed session cookie, good for 180 days on that browser:
 *
 *   seataxi_dash=<expiry, unix seconds>.<hex HMAC-SHA256(DASH_PASSWORD, 'dash:' + expiry)>
 *
 * Nothing is stored server-side, so changing the secret invalidates every session.
 */
import loginHtml from './login.html';

const COOKIE = 'seataxi_dash';
const SESSION_SECONDS = 180 * 86_400;
const ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Strict';
const enc = new TextEncoder();

const keyFor = (secret: string) =>
  crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

/** The Set-Cookie value that ends the session. */
export const CLEAR_SESSION = `${COOKIE}=; Max-Age=0; ${ATTRIBUTES}`;

/** The login form, with an optional error line (plain text, no markup). */
export const loginPage = (message = '') =>
  loginHtml.replace('<!--error-->', message && `<p class="err" role="alert">${message}</p>`);

/** Whether `given` is the password. Both sides are HMACed first, so the comparison takes the same time whatever the input. */
export async function passwordMatches(given: string, secret: string): Promise<boolean> {
  const key = await keyFor(secret);
  const expected = await crypto.subtle.sign('HMAC', key, enc.encode(`password:${secret}`));
  return crypto.subtle.verify('HMAC', key, expected, enc.encode(`password:${given}`));
}

/** The Set-Cookie value for a new session. */
export async function newSession(secret: string): Promise<string> {
  const expiry = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const mac = await crypto.subtle.sign('HMAC', await keyFor(secret), enc.encode(`dash:${expiry}`));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${COOKIE}=${expiry}.${hex}; Max-Age=${SESSION_SECONDS}; ${ATTRIBUTES}`;
}

/** Whether the request carries an unexpired session cookie signed with this secret. */
export async function hasSession(request: Request, secret: string): Promise<boolean> {
  const value = (request.headers.get('cookie') ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`));
  const m = value && /^(\d{1,12})\.([0-9a-f]{64})$/.exec(value.slice(COOKIE.length + 1));
  if (!m || Number(m[1]) <= Date.now() / 1000) return false;
  const mac = Uint8Array.from(m[2].match(/../g)!, (h) => parseInt(h, 16));
  return crypto.subtle.verify('HMAC', await keyFor(secret), mac, enc.encode(`dash:${m[1]}`));
}
