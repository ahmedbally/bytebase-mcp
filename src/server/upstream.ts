/**
 * Bridge to the Bytebase instance's built-in MCP server (`<BYTEBASE_URL>/mcp`).
 *
 * Bytebase ships its own tools there (query_database, get_schema,
 * propose_database_change, decide_issue, call_api, ...), and since 3.22 that
 * is the only place an OAuth token is accepted. This module is an MCP client
 * for that endpoint; index.ts lists its tools next to the native ones and
 * forwards calls verbatim, so every tool a Bytebase version serves is
 * available without this package re-implementing (and drifting from) it.
 *
 * Auth goes through a custom fetch, not the SDK's authProvider: on a 401 the
 * SDK would refresh by itself and spend Bytebase's single-use refresh token
 * outside the cross-process lock in oauthtoken.ts. Here every renewal takes
 * that one locked path (session.ts reauthenticate).
 *
 * Elicitation: several tools ask the user to confirm (MCP form elicitation)
 * in the middle of tools/call. The client declares form elicitation only when
 * the downstream client did, and relays each request to it; without it
 * Bytebase falls back to asking in chat. That is why the session can only be
 * opened after the downstream initialize request is read.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ElicitRequestSchema,
  ToolListChangedNotificationSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';

import { fetchWithProxy } from '../core/http.js';
import { getAccessToken, mcpResourceUrl } from '../auth/oauthtoken.js';
import { log, reauthenticate } from '../auth/session.js';

/** A person filling a confirmation form can take a while. */
const LONG_TIMEOUT_MS = 30 * 60 * 1000;

export interface UpstreamOptions {
  /** The downstream server, for relaying elicitation requests to our client. */
  downstream: Server;
  /** Whether the downstream client declared form elicitation. */
  elicitation: boolean;
  clientInfo: { name: string; version: string };
  /** Called when the instance's tool list changed. */
  onToolsChanged: () => void;
}

/** fetch that carries the OAuth bearer and renews it, under the lock, on 401. */
async function authorizedFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  const send = (token: string) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    return fetchWithProxy(String(url), { ...init, headers, redirect: 'manual' });
  };
  const token = await getAccessToken();
  const res = await send(token);
  if (res.status !== 401) return res;
  await reauthenticate(token);
  return send(await getAccessToken());
}

export class Upstream {
  private client?: Client;
  private connecting?: Promise<Client>;
  private toolCache?: Tool[];
  instructions?: string;
  serverVersion?: string;

  constructor(private readonly opts: UpstreamOptions) {}

  get connected(): boolean {
    return Boolean(this.client);
  }

  /** Opens the session once; concurrent callers share the attempt. */
  connect(): Promise<Client> {
    if (this.client) return Promise.resolve(this.client);
    this.connecting ??= this.open().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async open(): Promise<Client> {
    const client = new Client(this.opts.clientInfo, {
      capabilities: this.opts.elicitation ? { elicitation: { form: {} } } : {},
    });
    if (this.opts.elicitation) {
      client.setRequestHandler(ElicitRequestSchema, (request, extra) =>
        this.opts.downstream.elicitInput(request.params, { timeout: LONG_TIMEOUT_MS, signal: extra.signal }),
      );
    }
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      this.toolCache = undefined;
      this.opts.onToolsChanged();
    });
    client.onclose = () => {
      if (this.client === client) this.client = undefined;
    };
    const transport = new StreamableHTTPClientTransport(new URL(mcpResourceUrl()), {
      fetch: authorizedFetch as never,
    });
    await client.connect(transport);
    this.instructions = client.getInstructions();
    this.serverVersion = client.getServerVersion()?.version;
    this.client = client;
    log(`connected to ${mcpResourceUrl()} (${this.serverVersion ?? 'unknown version'})`);
    return client;
  }

  /** Whether the last listed tools include `name` (false before the first list). */
  knows(name: string): boolean {
    return Boolean(this.toolCache?.some((t) => t.name === name));
  }

  async listTools(): Promise<Tool[]> {
    if (this.toolCache) return this.toolCache;
    const list = async (client: Client) => {
      const tools: Tool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : {});
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      return tools;
    };
    const client = await this.connect();
    let tools: Tool[];
    try {
      tools = await list(client);
    } catch (err) {
      // Listing is safe to repeat: recover a lost session here too.
      if (!(err instanceof StreamableHTTPError && err.code === 404)) throw err;
      log('the Bytebase MCP session expired; reconnecting');
      await this.reset(client);
      tools = await list(await this.connect());
    }
    this.toolCache = tools;
    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown> | undefined,
    options: { signal?: AbortSignal; onprogress?: (p: { progress: number; total?: number; message?: string }) => void },
  ): Promise<CallToolResult> {
    const call = (client: Client) =>
      client.callTool({ name, arguments: args }, undefined, {
        signal: options.signal,
        timeout: LONG_TIMEOUT_MS,
        resetTimeoutOnProgress: true,
        onprogress: options.onprogress,
      }) as Promise<CallToolResult>;
    const client = await this.connect();
    try {
      return await call(client);
    } catch (err) {
      // Only a lost session (HTTP 404) is retried: the server never ran the
      // call. Anything else may have reached it, and tools like
      // propose_database_change must not run twice.
      if (err instanceof StreamableHTTPError && err.code === 404) {
        log('the Bytebase MCP session expired; reconnecting');
        await this.reset(client);
        return call(await this.connect());
      }
      throw err;
    }
  }

  /**
   * Drops a session. With `failed`, only if it is still the current one: a
   * concurrent caller may already have reconnected, and closing that session
   * would abort calls in flight on it.
   */
  async reset(failed?: Client): Promise<void> {
    const client = this.client;
    if (failed && client !== failed) return;
    this.client = undefined;
    this.toolCache = undefined;
    await client?.close().catch(() => undefined);
  }
}
