#!/usr/bin/env node
/**
 * End-to-end test against a local Bytebase (Docker), over the real MCP stdio
 * protocol, as a client that supports form elicitation and accepts every form.
 *
 *   node test/docker-e2e.mjs <scenario> <bytebaseUrl> <mcpHome> [database]
 *
 * Scenarios:
 *   oauth-new   Bytebase >= 3.22, OAuth only: instance tools work, native tools
 *               are hidden and explain why when called.
 *   api-new     Bytebase >= 3.22, OAuth + API token (BYTEBASE_EMAIL/PASSWORD in
 *               env): native and instance tools both work.
 *   oauth-old   Bytebase < 3.22, OAuth only: native tools work over OAuth and the
 *               instance tools are listed and callable.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const [scenario, base, home, database = 'shop'] = process.argv.slice(2);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) failures++;
};
const text = (r) => (r.content ?? []).map((c) => c.text ?? '').join('\n');

const env = { ...process.env, BYTEBASE_URL: base, BYTEBASE_MCP_HOME: home, BYTEBASE_ALLOW_WRITE: '1' };
if (scenario !== 'api-new') {
  delete env.BYTEBASE_EMAIL;
  delete env.BYTEBASE_PASSWORD;
}
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(root, 'dist', 'index.js')],
  env,
  stderr: 'pipe',
});
let serverLog = '';
transport.stderr?.on('data', (d) => (serverLog += d));

const client = new Client({ name: 'e2e', version: '0' }, { capabilities: { elicitation: { form: {} } } });
const elicitations = [];
client.setRequestHandler(ElicitRequestSchema, async (req) => {
  elicitations.push(req.params);
  // Accept with every boolean field true and the first option of each enum.
  const content = {};
  for (const [k, s] of Object.entries(req.params.requestedSchema?.properties ?? {})) {
    content[k] = s.type === 'boolean' ? true : s.enum ? s.enum[0] : s.oneOf ? s.oneOf[0].const : s.default ?? '';
  }
  return { action: 'accept', content };
});

await client.connect(transport);
const instructions = client.getInstructions() ?? '';
const { tools } = await client.listTools();
const names = tools.map((t) => t.name);
const native = names.filter((n) => n.startsWith('bytebase_'));
const instance = names.filter((n) => !n.startsWith('bytebase_'));
console.log(`tools: native=${native.length} instance=${instance.length} [${instance.join(', ')}]`);

// 3.20's built-in server sends no instructions; then ours describe the instance tools.
check(
  'instructions cover the instance tools',
  scenario === 'oauth-old'
    ? /Instance tools/.test(instructions)
    : /Instance tools \(served by this Bytebase instance\)/.test(instructions),
);
check('instance tools listed', instance.includes('query_database') && instance.includes('get_schema'));

const q = await client.callTool({
  name: 'query_database',
  arguments: { database, statement: 'SELECT count(*) AS n FROM customers' },
});
check('query_database returns rows', !q.isError && /\b3\b/.test(text(q)), text(q).slice(0, 160).replace(/\s+/g, ' '));

const s = await client.callTool({ name: 'get_schema', arguments: { database, table: 'customers' } });
check('get_schema describes the table', !s.isError && /email/.test(text(s)), text(s).slice(0, 120).replace(/\s+/g, ' '));

if (scenario === 'oauth-new') {
  check('native tools hidden without an API token', native.length === 0);
  const n = await client.callTool({ name: 'bytebase_list_projects', arguments: {} });
  check('native call explains the 3.22 refusal', n.isError && /3\.22\+/.test(text(n)));

  // A write through query_database makes Bytebase ask the user (elicitation).
  const w = await client.callTool({
    name: 'query_database',
    arguments: { database, statement: "UPDATE orders SET status = status WHERE id = 1" },
  });
  check('elicitation relayed to the client', elicitations.length > 0, `${elicitations.length} form(s); result: ${text(w).slice(0, 140).replace(/\s+/g, ' ')}`);
} else {
  // The 0.2/0.3 tools stay, by name, in the default toolsets.
  const legacy = ['whoami', 'list_projects', 'list_databases', 'search_tables', 'describe_table', 'query', 'query_history', 'list_issues',
    'create_plan', 'get_plan', 'update_plan', 'list_issue_labels', 'submit_plan_for_review', 'close_plan'].map((n) => `bytebase_${n}`);
  const names = new Set(native.map((t) => t.name ?? t));
  check('native tools listed (0.3 tools kept)', legacy.every((n) => names.has(n)), `${native.length}`);
  const p = await client.callTool({ name: 'bytebase_list_projects', arguments: {} });
  check('bytebase_list_projects works', !p.isError, text(p).slice(0, 120).replace(/\s+/g, ' '));
  const nq = await client.callTool({
    name: 'bytebase_query',
    arguments: { database, statement: 'SELECT email FROM customers ORDER BY id' },
  });
  check('bytebase_query works', !nq.isError && /a@x\.com/.test(text(nq)), text(nq).slice(0, 160).replace(/\s+/g, ' '));
  const who = await client.callTool({ name: 'bytebase_whoami', arguments: {} });
  check('bytebase_whoami works', !who.isError, text(who).slice(0, 200).replace(/\s+/g, ' '));
}

const bad = await client.callTool({ name: 'bytebase_describe_table', arguments: { table: 42 } });
check('native args validated', bad.isError && /Invalid arguments/.test(text(bad)) || native.length === 0);

await client.close();
if (failures) console.log(`\n--- server stderr ---\n${serverLog}`);
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
