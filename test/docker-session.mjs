#!/usr/bin/env node
/**
 * Test helper: run the real `auth --session` capture against a local Bytebase
 * with headless Chrome, signing in through the page (password login) where a
 * human would use SSO. Run twice to check a second capture ignores the first
 * session's cookies left in the profile.
 *
 *   node test/docker-session.mjs <bytebaseUrl> <email> <password> <mcpHome>
 */
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'undici';

const [base, email, password, home] = process.argv.slice(2);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = 9339;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function evalInPage(expression) {
  for (let i = 0; i < 60; i++) {
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => []);
    const page = targets.find((t) => t.type === 'page' && t.url.startsWith(base));
    if (page) {
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        ws.addEventListener('open', () =>
          ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })),
        );
        ws.addEventListener('message', (ev) => {
          const m = JSON.parse(String(ev.data));
          if (m.id === 1) { ws.close(); m.error ? reject(new Error(m.error.message)) : resolve(m.result?.result?.value); }
        });
      });
    }
    await sleep(500);
  }
  throw new Error('Bytebase page never opened');
}

async function capture(label) {
  const started = Date.now();
  const child = spawn(process.execPath, [join(root, 'dist', 'auth.js'), '--session'], {
    env: { ...process.env, BYTEBASE_URL: base, BYTEBASE_MCP_HOME: home, BYTEBASE_CHROME_HEADLESS: '1', BYTEBASE_CHROME_DEBUG_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise((r) => child.on('exit', r));
  // A second capture must not finish on the first session's cookies.
  const early = await Promise.race([exited.then(() => true), sleep(5000).then(() => false)]);
  if (early) return { label, ok: false, why: `exited before sign-in: ${out.trim()}` };
  const status = await evalInPage(
    `fetch('/v1/auth/login', {method:'POST', headers:{'content-type':'application/json'}, credentials:'include',
      body: JSON.stringify({email:${JSON.stringify(email)}, password:${JSON.stringify(password)}, web:true})}).then(r => r.status)`,
  );
  const code = await exited;
  return { label, ok: code === 0 && status === 200, why: `login HTTP ${status}, exit ${code}, ${Math.round((Date.now() - started) / 1000)}s: ${out.trim().split('\n').pop()}` };
}

const results = [await capture('first capture'), await capture('second capture (stale cookies in profile)')];
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.label} — ${r.why}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
