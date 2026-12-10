/**
 * Headless Chrome over the DevTools protocol, for the scripts that drive a dev build (scripts/bench,
 * scripts/drive): a flattened-session connection, a tab, and a browser to connect to.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STARTS } from '../src/starts.ts';

/**
 * `url` straight past the neighbourhood picker: a link to a start (src/picker.ts reads ?start=), the
 * first unless `url` names one. The picker holds the far field back until a pick, so a page loaded
 * without one never finishes loading.
 */
export function pastPicker(url: string): string {
  const u = new URL(url);
  if (!u.searchParams.has('start')) u.searchParams.set('start', STARTS[0].id);
  return u.href;
}

/** A DevTools protocol connection over the browser's WebSocket (flattened sessions). */
export class Cdp {
  private seq = 0;
  private readonly waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; method: string }>();
  /** Uncaught page exceptions, newest last (reported when a wait times out). */
  readonly errors: string[] = [];
  private readonly listeners: { method: string; fn: (params: Record<string, unknown>) => void }[] = [];

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (e) => {
      const msg = JSON.parse(String(e.data)) as {
        id?: number; result?: unknown; error?: { message: string };
        method?: string; params?: { exceptionDetails?: { text: string; exception?: { description?: string } } };
      };
      for (const l of this.listeners) if (l.method === msg.method) l.fn(msg.params as Record<string, unknown>);
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params!.exceptionDetails!;
        this.errors.push((d.exception?.description ?? d.text).slice(0, 500));
        return;
      }
      const w = msg.id === undefined ? undefined : this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id!);
      if (msg.error) w.reject(new Error(`${w.method}: ${msg.error.message}`));
      else w.resolve(msg.result);
    });
    ws.addEventListener('close', () => {
      for (const w of this.waiting.values()) w.reject(new Error(`${w.method}: the browser connection closed`));
      this.waiting.clear();
    });
  }

  /** Calls `fn` with the params of every `method` event (from any session). */
  on(method: string, fn: (params: Record<string, unknown>) => void) {
    this.listeners.push({ method, fn });
  }

  static async connect(url: string) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error(`cannot connect to ${url}`)), { once: true });
    });
    return new Cdp(ws);
  }

  send<T = Record<string, unknown>>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    const id = ++this.seq;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject, method }));
  }

  /**
   * A tab in its own window (in a shared browser another tab brought to front would stop this
   * one's frames), closed on exit or Ctrl-C.
   */
  async openTab() {
    const { targetId } = await this.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', newWindow: true });
    const { sessionId } = await this.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.on(signal, () => void this.send('Target.closeTarget', { targetId }).finally(() => process.exit(130)));
    }
    return new Tab(this, sessionId, targetId);
  }

  close() {
    this.ws.close();
  }
}

/** A tab, driven through its session. */
export class Tab {
  constructor(private readonly cdp: Cdp, readonly session: string, readonly target: string) {}

  send<T = Record<string, unknown>>(method: string, params: object = {}) {
    return this.cdp.send<T>(method, params, this.session);
  }

  async eval<T>(expression: string): Promise<T> {
    const r = await this.send<{ result: { value: T }; exceptionDetails?: { exception?: { description?: string }; text: string } }>(
      'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  async until(expression: string, timeoutMs: number, what: string) {
    const end = Date.now() + timeoutMs;
    const errors = this.cdp.errors.length;
    // A frame that throws every time never gets there: stop after a burst of page exceptions.
    while (Date.now() < end && this.cdp.errors.length - errors < 50) {
      if (await this.eval<boolean>(expression).catch(() => false)) return;
      await sleep(500);
    }
    const state = await this.eval<unknown>('window.__game && { stream: (({ loaded, pending, inflight, gate, center }) => ({ loaded, pending, inflight, gate, center }))(__game.world.streamStats()), deferred: performance.getEntriesByName("seataxi-deferred-done").length > 0 }').catch(() => null);
    throw new Error(`timed out waiting for ${what}: ${JSON.stringify(state)}; page errors: ${this.cdp.errors.slice(errors).slice(-3).join(' | ') || 'none'}`);
  }

  close() {
    return this.cdp.send('Target.closeTarget', { targetId: this.target }).catch(() => {});
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The DevTools WebSocket to use: `browser` as given (ws://…) or looked up (http://host:port), else a
 * headless Chrome launched for this process (`chrome`, or $CHROME, or the usual install path), with
 * `flags` added to its command line.
 */
export async function browserUrl(browser: string | undefined, chrome: string | undefined, flags: string[] = []) {
  if (browser?.startsWith('ws')) return browser;
  if (browser) {
    const v = await (await fetch(new URL('/json/version', browser))).json() as { webSocketDebuggerUrl: string };
    return v.webSocketDebuggerUrl;
  }
  const exe = chrome ?? process.env.CHROME ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
  const proc = spawn(exe, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${mkdtempSync(join(tmpdir(), 'seataxi-cdp-'))}`,
    '--no-first-run', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--autoplay-policy=no-user-gesture-required', ...flags,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  process.on('exit', () => proc.kill());
  return new Promise<string>((resolve, reject) => {
    let err = '';
    proc.stderr.on('data', (d: Buffer) => {
      err += d;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
      if (m) resolve(m[1]);
    });
    proc.on('exit', (code) => reject(new Error(`Chrome exited (${code}): ${err.slice(-500)}`)));
  });
}
