/**
 * `npm run auth -- --session`: sign in to Bytebase in a dedicated Chrome
 * profile and store the session cookies as the native tools' API credential.
 *
 * You do the sign-in yourself (SSO, 2FA, whatever the instance requires); this
 * only opens the window and, once Bytebase has set its httpOnly `access-token`
 * cookie, reads it with `refresh-token` through the Chrome DevTools Protocol.
 *
 * A dedicated --user-data-dir is required, not a preference: Chrome 136+
 * ignores --remote-debugging-port on the default profile. The on-disk cookie
 * store is never read (it is App-Bound-Encrypted, and decrypting it is the
 * malware pattern that encryption defends against).
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { WebSocket } from 'undici';

import { writeSession } from './apitoken.js';
import { configDir, resourceUrl } from './oauthtoken.js';

const PORT = Number(process.env.BYTEBASE_CHROME_DEBUG_PORT ?? 9333);
const SIGN_IN_TIMEOUT_MS = Number(process.env.BYTEBASE_LOGIN_TIMEOUT_MS ?? 15 * 60 * 1000);

function findChrome(): string | undefined {
  return [
    process.env.BYTEBASE_CHROME_PATH,
    process.env.ProgramFiles && `${process.env.ProgramFiles}\\Google\\Chrome\\Application\\chrome.exe`,
    process.env['ProgramFiles(x86)'] && `${process.env['ProgramFiles(x86)']}\\Google\\Chrome\\Application\\chrome.exe`,
    process.env.LOCALAPPDATA && `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
  ]
    .filter((p): p is string => Boolean(p))
    .find((p) => existsSync(p));
}

async function debugEndpoint(): Promise<string | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok ? ((await res.json()) as { webSocketDebuggerUrl?: string }).webSocketDebuggerUrl : undefined;
  } catch {
    return undefined;
  }
}

/** Launches (or reuses) the debug Chrome on a blank page; the caller opens Bytebase. */
async function launchChrome(): Promise<string> {
  const running = await debugEndpoint();
  if (running) return running;
  const chrome = findChrome();
  if (!chrome) throw new Error('Chrome not found. Set BYTEBASE_CHROME_PATH to the Chrome executable.');
  const profile = process.env.BYTEBASE_CHROME_PROFILE ?? join(configDir(), 'chrome-profile');
  mkdirSync(profile, { recursive: true });
  spawn(
    chrome,
    [
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      // For automated runs (tests, a sign-in that needs no human step).
      ...(/^(1|true|yes)$/i.test(process.env.BYTEBASE_CHROME_HEADLESS ?? '') ? ['--headless=new'] : []),
      'about:blank',
    ],
    { detached: true, stdio: 'ignore' },
  ).unref();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const ws = await debugEndpoint();
    if (ws) return ws;
  }
  throw new Error(`Chrome started but its debug port ${PORT} never came up`);
}

/** One-shot CDP call over the browser-level WebSocket. */
function cdp<T>(wsUrl: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`CDP ${method} timed out`));
    }, 15_000);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ id: 1, method, params })));
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('Chrome DevTools connection failed'));
    });
    ws.addEventListener('message', (ev: { data: unknown }) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: T; error?: { message: string } };
      if (msg.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result as T);
    });
  });
}

interface Cookie {
  name: string;
  value: string;
  domain: string;
}

async function bytebaseCookies(wsUrl: string): Promise<Map<string, string>> {
  const host = new URL(resourceUrl()).hostname;
  const { cookies } = await cdp<{ cookies: Cookie[] }>(wsUrl, 'Storage.getCookies');
  const out = new Map<string, string>();
  for (const c of cookies ?? []) {
    const dom = c.domain.replace(/^\./, '');
    if (host === dom || host.endsWith(`.${dom}`)) out.set(c.name, c.value);
  }
  return out;
}

/**
 * Expire this host's cookies left in the profile by an earlier sign-in. Bytebase
 * gives `access-token` the refresh token's lifetime, so a dead pair would
 * otherwise be read back at once. Scoped to the host on purpose: clearing every
 * cookie would also drop the profile's IdP (e.g. Google) session.
 */
async function expireBytebaseCookies(wsUrl: string): Promise<void> {
  const host = new URL(resourceUrl()).hostname;
  const { cookies } = await cdp<{ cookies: (Cookie & { path: string })[] }>(wsUrl, 'Storage.getCookies');
  const stale = (cookies ?? []).filter((c) => {
    const dom = c.domain.replace(/^\./, '');
    return host === dom || host.endsWith(`.${dom}`);
  });
  if (!stale.length) return;
  await cdp(wsUrl, 'Storage.setCookies', {
    cookies: stale.map((c) => ({ name: c.name, value: '', domain: c.domain, path: c.path, expires: 1 })),
  });
}

/** Open the sign-in window, wait for the session cookies, store them. */
export async function captureBrowserSession(print: (s: string) => void): Promise<void> {
  const url = resourceUrl();
  const ws = await launchChrome();
  await expireBytebaseCookies(ws);
  await cdp(ws, 'Target.createTarget', { url });
  print(`Sign in to Bytebase in the Chrome window that opened (${url}). Waiting for the session...`);
  const deadline = Date.now() + SIGN_IN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const jar = await bytebaseCookies(ws).catch(() => new Map<string, string>());
    const access = jar.get('access-token');
    if (access) {
      writeSession({ access_token: access, refresh_token: jar.get('refresh-token') });
      print(jar.get('refresh-token') ? 'Session stored (with refresh token).' : 'Session stored (no refresh token: it lasts until it expires).');
      await cdp(ws, 'Browser.close').catch(() => undefined);
      return;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`no Bytebase session after ${SIGN_IN_TIMEOUT_MS / 60000} min`);
}
