#!/usr/bin/env node
/**
 * bytebase-mcp — MCP server for Bytebase.
 *
 * Two tool sources (server/host.ts): the native `bytebase_*` tools over the
 * Connect-RPC API, and the instance's own tools from its built-in /mcp
 * endpoint (server/upstream.ts). Native tools authenticate with an API token
 * when one is configured (auth/apitoken.ts) and with the OAuth token
 * otherwise; which of them exist follows the connected version
 * (core/compat.ts) and the policy (core/policy.ts).
 *
 * stdout is the MCP transport. Never console.log here; diagnostics go to stderr.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { apiCredentialKind, describeApiCredential, getApiToken } from './auth/apitoken.js';
import { hasGrant } from './auth/oauthtoken.js';
import { reauthenticate } from './auth/session.js';
import { makeTokenSource } from './auth/token.js';
import { Catalog } from './core/catalog.js';
import { BytebaseClient } from './core/client.js';
import { loadDotEnv } from './core/env.js';
import { packageRoot } from './core/paths.js';
import { policyFromEnv } from './core/policy.js';
import { SchemaCache } from './core/schema.js';
import { ServerInfo } from './core/serverinfo.js';
import { ToolHost, versionAtLeast } from './server/host.js';
import { allTools } from './tools/index.js';
import { ALL_TOOLSETS, DEFAULT_TOOLSETS, type ServerConfig, type Toolset } from './tools/types.js';

loadDotEnv();

const VERSION = (JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as { version: string }).version;

const BASE_URL = (process.env.BYTEBASE_URL ?? '').replace(/\/+$/, '');
if (!BASE_URL) {
  process.stderr.write('bytebase-mcp: BYTEBASE_URL is not set.\n  BYTEBASE_URL=https://bytebase.example.com\n');
  process.exit(1);
}

const cfg: ServerConfig = {
  ...policyFromEnv(),
  baseUrl: BASE_URL,
  defaultLimit: Number(process.env.BYTEBASE_DEFAULT_LIMIT ?? 200),
  maxLimit: Number(process.env.BYTEBASE_MAX_LIMIT ?? 5000),
};

/** BYTEBASE_TOOLSETS: comma list; "all"; "default" (the default); "+x" adds to it. */
function parseToolsets(raw: string | undefined): Set<Toolset> {
  if (!raw?.trim()) return new Set(DEFAULT_TOOLSETS);
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const out = new Set<Toolset>(parts.every((p) => p.startsWith('+')) ? DEFAULT_TOOLSETS : []);
  for (const part of parts.map((p) => p.replace(/^\+/, ''))) {
    if (part === 'all') ALL_TOOLSETS.forEach((t) => out.add(t));
    else if (part === 'default') DEFAULT_TOOLSETS.forEach((t) => out.add(t));
    else if ((ALL_TOOLSETS as string[]).includes(part)) out.add(part as Toolset);
    else process.stderr.write(`bytebase-mcp: unknown toolset "${part}" ignored (known: ${ALL_TOOLSETS.join(', ')})\n`);
  }
  out.add('core');
  return out;
}

const tokenSource = makeTokenSource();
if (!hasGrant() && !apiCredentialKind()) {
  // Not fatal: surfaced clearly on first use. No sign-in is attempted from
  // inside the MCP server — the login is an explicit, user-run command.
  process.stderr.write(`bytebase-mcp: not signed in yet (${tokenSource.describe()}). Run the login command first.\n`);
}

// On 401 the client calls reauthorize() then retries once. Native tools prefer
// an API token: Bytebase >= 3.22 refuses the OAuth token on the general API.
const client = new BytebaseClient({
  baseUrl: BASE_URL,
  token: async () => (await getApiToken()) ?? tokenSource.get(),
  reauthorize: async (stale) => {
    if (apiCredentialKind()) await getApiToken(stale);
    else await reauthenticate(stale);
  },
});
const info = new ServerInfo(BASE_URL, client);
const catalog = new Catalog(client);
const schemas = new SchemaCache(client);

const SOURCES = (['all', 'native', 'instance'] as const).find((v) => v === process.env.BYTEBASE_TOOLS) ?? 'all';
const TOOLSETS = parseToolsets(process.env.BYTEBASE_TOOLSETS);

const host = new ToolHost({
  name: 'bytebase-mcp',
  version: VERSION,
  cfg,
  client,
  info,
  catalog,
  schemas,
  sources: SOURCES,
  toolsets: TOOLSETS,
  nativeInstructions:
    "bytebase_* tools are this package's own: catalog and schema search, read-only-by-default SQL, query " +
    'history, SQL change plans (create, edit, submit for review, close), and higher-level flows over issues and ' +
    'rollouts. Databases are referenced as <environment>/<instance>/<database> or a bare name when unambiguous. ' +
    'Tools that change something preview the change first; follow what they return.',
  // Hidden only when they cannot work: no API token and an instance that
  // refuses the OAuth token on its API (>= 3.22). Unknown version -> shown.
  nativeAvailable: (version) => Boolean(apiCredentialKind()) || !versionAtLeast(version, 3, 22),
  nativeUnavailableMessage:
    'This Bytebase version (3.22+) accepts the OAuth token only at /mcp, so the native bytebase_* tools ' +
    'need an API token: set BYTEBASE_SERVICE_ACCOUNT + BYTEBASE_SERVICE_KEY, or run `npm run auth -- --session`. ' +
    'Meanwhile use the instance tools (query_database, get_schema, propose_database_change, call_api, ...).',
});
host.register(allTools(cfg));

async function main() {
  await host.server.connect(new StdioServerTransport());
  const gates = [
    cfg.allowWriteSql ? 'write SQL' : 'read-only SQL',
    cfg.allowChanges ? 'changes ON' : 'changes off',
    cfg.allowAdmin ? 'admin ON' : 'admin off',
  ].join(', ');
  process.stderr.write(
    `bytebase-mcp ${VERSION} ready → ${BASE_URL} (${gates}; sources: ${SOURCES}; toolsets: ${[...TOOLSETS].join(',')}; ` +
      `oauth: ${tokenSource.describe()}; api: ${describeApiCredential()})\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`bytebase-mcp fatal: ${(err as Error).message}\n`);
  process.exit(1);
});
