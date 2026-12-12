#!/usr/bin/env node
/**
 * Test helper: run the real `auth` OAuth login against a local Bytebase (Docker)
 * and play the browser's part — follow the authorization URL to the consent
 * page and approve it as a signed-in user — so E2E tests need no human.
 *
 *   node test/docker-login.mjs <bytebaseUrl> <email> <password> <mcpHome> [callbackPort]
 *
 * Only for local test instances: it signs in with a password.
 */

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [base, email, password, home, port = '51799'] = process.argv.slice(2);
if (!home) {
  console.error('usage: docker-login.mjs <bytebaseUrl> <email> <password> <mcpHome> [callbackPort]');
  process.exit(2);
}
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const loginRes = await fetch(`${base}/v1/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email, password, web: false }),
});
const { token } = await loginRes.json();
if (!token) throw new Error(`admin login failed: HTTP ${loginRes.status}`);

const child = spawn(process.execPath, [join(root, 'dist', 'auth.js')], {
  env: { ...process.env, BYTEBASE_URL: base, BYTEBASE_MCP_HOME: home, BYTEBASE_CALLBACK_PORT: port },
  stdio: ['ignore', 'pipe', 'inherit'],
});
let out = '';
const authorizeUrl = await new Promise((resolve, reject) => {
  child.stdout.on('data', (d) => {
    out += d;
    const m = /(https?:\/\/\S+\/authorize\?\S+)/.exec(out);
    if (m) resolve(m[1]);
  });
  child.on('exit', (code) => reject(new Error(`auth exited (${code}) before printing a URL:\n${out}`)));
});

// The authorize endpoint redirects to the consent page with the vetted params.
const step1 = await fetch(authorizeUrl, { redirect: 'manual' });
const consent = new URL(step1.headers.get('location'), base);
const form = new URLSearchParams(consent.searchParams);
form.set('action', 'allow');
const step2 = await fetch(`${base}/api/oauth2/authorize`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Bearer ${token}` },
  body: form,
  redirect: 'manual',
});
const html = await step2.text();
const cb = /(http:\/\/127\.0\.0\.1:\d+\/callback\?[^"'<\s]+)/.exec(html.replace(/&amp;/g, '&'));
if (!cb) throw new Error(`consent did not return a callback URL (HTTP ${step2.status}): ${html.slice(0, 300)}`);
await fetch(cb[1]);

const code = await new Promise((r) => child.on('exit', r));
process.stdout.write(out);
process.exit(code ?? 1);
