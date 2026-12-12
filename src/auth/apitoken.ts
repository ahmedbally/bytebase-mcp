/**
 * API credential for the native `bytebase_*` tools.
 *
 * Why this exists: since Bytebase 3.22.0 (bytebase/bytebase#21123) the general
 * Connect API refuses tokens minted by the MCP OAuth server — "MCP tokens are
 * only accepted at /mcp; use a service account for the API". The OAuth grant
 * still drives the instance's own /mcp tools (upstream.ts), but the native
 * tools need a token the API accepts: a `bb.user.access` token, the same kind
 * the web UI holds. Sources, first match wins:
 *
 *   1. BYTEBASE_API_TOKEN               a token pasted by the user (no refresh)
 *   2. BYTEBASE_SERVICE_ACCOUNT + _KEY  service-account login (Bytebase's own
 *      (or BYTEBASE_EMAIL + _PASSWORD)  recommendation); re-login on expiry
 *   3. browser session                  `npm run auth -- --session`: you sign in
 *                                       (SSO included) in a dedicated Chrome
 *                                       profile; the session cookies are stored
 *                                       and rotated via /v1/auth/refresh
 *
 * With none configured the native tools fall back to the OAuth token, which
 * Bytebase < 3.22 still accepts on the API.
 *
 * Session refresh tokens are treated as single-use: rotation happens under a
 * cross-process lock and re-reads the file after taking it, like oauthtoken.ts.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { fetchWithProxy } from '../core/http.js';
import { configDir, resourceUrl, withLock } from './oauthtoken.js';
import { expiresAtMs } from '../core/jwt.js';

export type ApiCredentialKind = 'static' | 'login' | 'session';

export class ApiTokenError extends Error {
  constructor(
    message: string,
    /** True when only a user action (new sign-in, new key) can repair it. */
    readonly needsUser: boolean,
  ) {
    super(message);
    this.name = 'ApiTokenError';
  }
}

const SKEW_MS = 120_000;
/** Well under the lock's 60s stale-break, so a hung request never lets a second process in. */
const REQUEST_TIMEOUT_MS = 15_000;

function loginCredentials(): { email: string; password: string } | undefined {
  const email = process.env.BYTEBASE_SERVICE_ACCOUNT ?? process.env.BYTEBASE_EMAIL;
  const password = process.env.BYTEBASE_SERVICE_KEY ?? process.env.BYTEBASE_PASSWORD;
  return email && password ? { email, password } : undefined;
}

/** Which API credential is configured, or undefined (native tools use OAuth). */
export function apiCredentialKind(): ApiCredentialKind | undefined {
  if (process.env.BYTEBASE_API_TOKEN) return 'static';
  if (loginCredentials()) return 'login';
  if (readSession()?.refresh_token || readSession()?.access_token) return 'session';
  return undefined;
}

export function describeApiCredential(): string {
  switch (apiCredentialKind()) {
    case 'static':
      return 'BYTEBASE_API_TOKEN';
    case 'login':
      return `login as ${loginCredentials()!.email}`;
    case 'session':
      return 'browser session (npm run auth -- --session)';
    default:
      return 'none (native tools use the OAuth token; Bytebase >= 3.22 refuses it on the API)';
  }
}

// ------------------------------------------------------------ session store

interface SessionState {
  access_token?: string;
  refresh_token?: string;
  saved_at?: string;
}

function sessionPath(): string {
  const slug = resourceUrl()
    .replace(/^https?:\/\//, '')
    .replace(/[^a-zA-Z0-9.-]+/g, '_');
  return join(configDir(), `${slug}.session.json`);
}

const SESSION_LOCK = () => join(configDir(), 'session.lock.dir');

function readSession(): SessionState | undefined {
  const p = sessionPath();
  if (!existsSync(p)) return undefined;
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as SessionState;
  } catch {
    return undefined;
  }
}

export function writeSession(state: SessionState): void {
  mkdirSync(configDir(), { recursive: true });
  const p = sessionPath();
  writeFileSync(`${p}.tmp`, `${JSON.stringify({ ...state, saved_at: new Date().toISOString() }, null, 2)}\n`, {
    mode: 0o600,
  });
  renameSync(`${p}.tmp`, p);
}

export function clearSession(): void {
  rmSync(sessionPath(), { force: true });
}

export function sessionFile(): string {
  return sessionPath();
}

function fresh(token: string | undefined): token is string {
  if (!token) return false;
  const exp = expiresAtMs(token);
  // A token whose expiry cannot be read is used until the server says 401.
  return exp === undefined || Date.now() < exp - SKEW_MS;
}

/** Parse Set-Cookie headers into name -> value. */
function setCookies(headers: Headers): Map<string, string> {
  const out = new Map<string, string>();
  const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  for (const line of list) {
    const [pair] = line.split(';');
    const eq = pair?.indexOf('=') ?? -1;
    if (!pair || eq < 1) continue;
    out.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return out;
}

async function refreshSession(stale?: string): Promise<string> {
  return withLock(async () => {
    const current = readSession();
    // Another process rotated while we waited: its token is the live one.
    if (current?.access_token && current.access_token !== stale && fresh(current.access_token)) {
      return current.access_token;
    }
    if (!current?.refresh_token) {
      throw new ApiTokenError('the browser session has no refresh token; run: npm run auth -- --session', true);
    }
    const cookies = [`refresh-token=${current.refresh_token}`];
    if (current.access_token) cookies.push(`access-token=${current.access_token}`);
    const res = await fetchWithProxy(`${resourceUrl()}/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', Cookie: cookies.join('; ') },
      body: '{}',
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await res.text();
    if (!res.ok) {
      const dead = res.status === 401 || /invalid refresh token|unauthenticated/i.test(body);
      throw new ApiTokenError(
        dead
          ? 'the Bytebase browser session expired; sign in again: npm run auth -- --session'
          : `session refresh failed (HTTP ${res.status}): ${body.slice(0, 160)}`,
        dead,
      );
    }
    const set = setCookies(res.headers);
    const access = set.get('access-token');
    if (!access) throw new ApiTokenError('session refresh returned no access-token cookie', false);
    writeSession({ access_token: access, refresh_token: set.get('refresh-token') || current.refresh_token });
    return access;
  }, SESSION_LOCK()).catch((err: unknown) => {
    if (err instanceof Error && err.name === 'OAuthError') {
      // withLock reports contention with the OAuth error type; say what it was.
      throw new ApiTokenError(`browser session: ${err.message.replace(/^oauth /, '')}`, false);
    }
    throw err;
  });
}

// ------------------------------------------------------------- login cache

let loginToken: string | undefined;
let loginInFlight: Promise<string> | undefined;
let lastLoginFailure = 0;
/** Bytebase locks an account after repeated failed logins; never hammer it. */
const LOGIN_BACKOFF_MS = 60_000;

async function login(): Promise<string> {
  const creds = loginCredentials()!;
  if (Date.now() - lastLoginFailure < LOGIN_BACKOFF_MS) {
    throw new ApiTokenError(
      `the last login as ${creds.email} failed less than a minute ago; not retrying yet (Bytebase locks accounts after repeated failures)`,
      true,
    );
  }
  const res = await fetchWithProxy(`${resourceUrl()}/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // web:false returns the token in the body; service accounts are refused web:true.
    body: JSON.stringify({ email: creds.email, password: creds.password, web: false }),
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  let body: { token?: string; message?: string; mfaTempToken?: string } = {};
  try {
    body = JSON.parse(text);
  } catch {
    /* reported below */
  }
  if (!res.ok || !body.token) {
    lastLoginFailure = Date.now();
    if (body.mfaTempToken) {
      throw new ApiTokenError(`${creds.email} requires MFA; use a service account or a browser session instead`, true);
    }
    throw new ApiTokenError(`login as ${creds.email} failed (HTTP ${res.status}): ${body.message ?? text.slice(0, 160)}`, true);
  }
  loginToken = body.token;
  return body.token;
}

// ----------------------------------------------------------------- public

/**
 * A token the general API accepts, or undefined when no API credential is
 * configured. Passing `stale` (the token a 401 came back for) forces renewal.
 */
export async function getApiToken(stale?: string): Promise<string | undefined> {
  switch (apiCredentialKind()) {
    case 'static':
      if (stale) throw new ApiTokenError('BYTEBASE_API_TOKEN was rejected or expired; replace it', true);
      return process.env.BYTEBASE_API_TOKEN!;
    case 'login':
      // A token other than the stale one is a renewal that already happened.
      if (fresh(loginToken) && loginToken !== stale) return loginToken;
      // One login at a time: parallel calls with a wrong key must not each
      // count as a failed attempt toward Bytebase's account lockout.
      loginInFlight ??= login().finally(() => {
        loginInFlight = undefined;
      });
      return loginInFlight;
    case 'session': {
      const s = readSession();
      if (!stale && fresh(s?.access_token)) return s!.access_token!;
      return refreshSession(stale ?? s?.access_token);
    }
    default:
      return undefined;
  }
}
