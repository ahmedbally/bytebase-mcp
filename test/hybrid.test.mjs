/**
 * Pure-logic tests for the native/instance split — no network, no token.
 * Run: npm test   (after npm run build)
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.BYTEBASE_MCP_HOME = mkdtempSync(join(tmpdir(), 'bbmcp-hybrid-'));
process.env.BYTEBASE_URL = 'https://bytebase.example.com';
for (const k of ['BYTEBASE_API_TOKEN', 'BYTEBASE_SERVICE_ACCOUNT', 'BYTEBASE_SERVICE_KEY', 'BYTEBASE_EMAIL', 'BYTEBASE_PASSWORD']) {
  delete process.env[k];
}

const { isMcpTokenRefusal } = await import('../dist/core/client.js');
const { versionAtLeast } = await import('../dist/server/host.js');
const { isSecureEndpoint, mcpResourceUrl, resourceUrl } = await import('../dist/auth/oauthtoken.js');
const api = await import('../dist/auth/apitoken.js');

let pass = 0;
const failures = [];
const t = (name, cond) => (cond ? pass++ : failures.push(name));

// Bytebase >= 3.22 refusal text (backend/api/auth/auth.go checkTokenAudience)
t('refusal detected', isMcpTokenRefusal('MCP tokens are only accepted at /mcp; use a service account for the API'));
t('other 401 not a refusal', !isMcpTokenRefusal('token expired'));
t('non-string not a refusal', !isMcpTokenRefusal(undefined));

t('3.22.0 >= 3.22', versionAtLeast('3.22.0', 3, 22));
t('3.25.1 >= 3.22', versionAtLeast('3.25.1', 3, 22));
t('4.0.0 >= 3.22', versionAtLeast('4.0.0', 3, 22));
t('3.20.0 < 3.22', !versionAtLeast('3.20.0', 3, 22));
t('3.9.9 < 3.22', !versionAtLeast('3.9.9', 3, 22));
t('unknown version is not >= 3.22', !versionAtLeast(undefined, 3, 22));
t('dev build string', !versionAtLeast('development', 3, 22));

t('https endpoint secure', isSecureEndpoint('https://bb.example.com/api/oauth2/token'));
t('loopback http allowed', isSecureEndpoint('http://localhost:8090/api/oauth2/token'));
t('127.0.0.1 http allowed', isSecureEndpoint('http://127.0.0.1:8090/x'));
t('remote http refused', !isSecureEndpoint('http://bb.example.com/api/oauth2/token'));
t('garbage refused', !isSecureEndpoint('not a url'));

t('state key unchanged (bare URL)', resourceUrl() === 'https://bytebase.example.com');
t('mcp resource is /mcp', mcpResourceUrl() === 'https://bytebase.example.com/mcp');

// credential chain precedence
t('no API credential by default', api.apiCredentialKind() === undefined);
t('getApiToken undefined without credential', (await api.getApiToken()) === undefined);
api.writeSession({ access_token: 'a', refresh_token: 'r' });
t('stored session detected', api.apiCredentialKind() === 'session');
process.env.BYTEBASE_EMAIL = 'sa@service.bytebase.com';
process.env.BYTEBASE_PASSWORD = 'key';
t('login beats session', api.apiCredentialKind() === 'login');
process.env.BYTEBASE_API_TOKEN = 'static';
t('static beats login', api.apiCredentialKind() === 'static');
t('static token returned', (await api.getApiToken()) === 'static');
let threw = false;
try {
  await api.getApiToken('static');
} catch (err) {
  threw = err.needsUser === true;
}
t('rejected static token asks the user', threw);
delete process.env.BYTEBASE_API_TOKEN;
delete process.env.BYTEBASE_EMAIL;
delete process.env.BYTEBASE_PASSWORD;
api.clearSession();
t('session cleared', api.apiCredentialKind() === undefined);

for (const f of failures) console.log(`FAIL  ${f}`);
console.log(`\nhybrid: passed=${pass} failed=${failures.length}`);
process.exit(failures.length ? 1 : 0);
