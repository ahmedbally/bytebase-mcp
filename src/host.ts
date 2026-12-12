/**
 * The MCP server: native `bytebase_*` tools plus the instance's own tools.
 *
 * Built on the low-level Server rather than McpServer because the tool list
 * has two sources. McpServer owns tools/list and tools/call and refuses a
 * second handler, while instance tools arrive as JSON Schema at run time. So
 * this keeps a small registry: native tools keep their zod schemas (converted
 * for tools/list, parsed on call); instance tools are listed and called
 * verbatim, `_meta`, annotations and outputSchema included.
 *
 * Client quirks this is shaped around (several clients read tools/list once
 * and ignore tools/list_changed; instructions only travel in the initialize
 * result):
 *   - initialize opens the instance session (bounded wait) so its
 *     instructions, which carry Bytebase's safety rules, reach the client;
 *   - the first tools/list waits for that session, and if it is still not up,
 *     lists a bundled snapshot of the instance tools rather than none.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  InitializeRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type InitializeResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { z, type ZodRawShape } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

import { hasGrant, logout } from './oauthtoken.js';
import { packageRoot } from './paths.js';
import { log } from './session.js';
import { Upstream } from './upstream.js';

export type ToolResult = CallToolResult;

interface NativeTool {
  name: string;
  title?: string;
  description: string;
  shape: ZodRawShape;
  handler: (args: any) => Promise<ToolResult>;
}

export interface HostOptions {
  name: string;
  version: string;
  /** Instructions describing the native tools; instance instructions follow. */
  nativeInstructions: string;
  /**
   * Whether the native tools can work. Called per tools/list with what is known
   * about the instance; returning false hides them (their calls still answer
   * with an explanation, for clients that cached the list).
   */
  nativeAvailable: (instanceVersion: string | undefined) => boolean;
  /** Message for a call to a hidden native tool. */
  nativeUnavailableMessage: string;
  /** BYTEBASE_TOOLS: which tool sets to offer. */
  toolSets: 'all' | 'native' | 'instance';
}

const INIT_WAIT_MS = Number(process.env.BYTEBASE_INIT_WAIT_MS ?? 5000);
const LIST_WAIT_MS = Number(process.env.BYTEBASE_LIST_WAIT_MS ?? 10000);

/**
 * Bytebase's rule for clients without form elicitation, restated for the case
 * where its instructions could not be fetched in time (it sends its own when
 * the session is up).
 */
const CONFIRM_IN_CHAT =
  'Before any Bytebase tool that changes data, schema, access or settings (for example a write through ' +
  'query_database, propose_database_change, decide_issue, grant_masking_exemption, set_just_in_time_access, ' +
  'administer_workspace), describe the change and get the user\'s explicit approval in chat first.';

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms).unref())]);
}

function versionAtLeast(version: string | undefined, major: number, minor: number): boolean {
  const m = /^v?(\d+)\.(\d+)/.exec(version ?? '');
  if (!m) return false;
  const [maj, min] = [Number(m[1]), Number(m[2])];
  return maj > major || (maj === major && min >= minor);
}
export { versionAtLeast };

/** Tool list bundled at build time from a Bytebase instance (scripts/sync-tools.mjs). */
function snapshotTools(): Tool[] {
  try {
    const raw = JSON.parse(readFileSync(join(packageRoot(), 'instance-tools.json'), 'utf8')) as { tools: Tool[] };
    return raw.tools ?? [];
  } catch {
    return [];
  }
}

export class ToolHost {
  readonly server: Server;
  private readonly native = new Map<string, NativeTool>();
  private upstream?: Upstream;

  constructor(private readonly opts: HostOptions) {
    this.server = new Server(
      { name: opts.name, version: opts.version },
      { capabilities: { tools: { listChanged: true } }, instructions: opts.nativeInstructions },
    );
    this.installHandlers();
  }

  /** Same shape as McpServer.registerTool, for the native tools. */
  registerTool(
    name: string,
    config: { title?: string; description: string; inputSchema: ZodRawShape },
    handler: (args: any) => Promise<ToolResult>,
  ): void {
    this.native.set(name, { name, title: config.title, description: config.description, shape: config.inputSchema, handler });
  }

  private get instanceEnabled(): boolean {
    return this.opts.toolSets !== 'native';
  }

  private installHandlers(): void {
    const server = this.server;
    const original = (server as unknown as { _oninitialize(r: unknown): Promise<InitializeResult> })._oninitialize.bind(server);

    server.setRequestHandler(InitializeRequestSchema, async (request) => {
      const result = await original(request);
      if (!this.instanceEnabled) return result;
      const caps = request.params.capabilities;
      // Bytebase's own test (declaresFormElicitation): an empty elicitation
      // object means form; otherwise form must be listed.
      const elicitation = Boolean(caps.elicitation && (Object.keys(caps.elicitation).length === 0 || 'form' in caps.elicitation));
      // A repeated initialize replaces the session; don't leak the old one.
      await this.upstream?.reset();
      this.upstream = new Upstream({
        downstream: server,
        elicitation,
        clientInfo: { name: this.opts.name, version: this.opts.version },
        onToolsChanged: () => void server.sendToolListChanged().catch(() => undefined),
      });
      let instanceInstructions: string | undefined;
      if (hasGrant()) {
        const up = this.upstream;
        const connected = await withTimeout(
          up.connect().then(
            () => true,
            (err) => {
              log(`instance tools unavailable: ${(err as Error).message}`);
              return false;
            },
          ),
          INIT_WAIT_MS,
        );
        if (connected) instanceInstructions = up.instructions;
      }
      const parts = this.opts.toolSets === 'instance' ? [] : [this.opts.nativeInstructions];
      if (instanceInstructions) {
        parts.push(`Instance tools (served by this Bytebase instance):\n${instanceInstructions}`);
      } else {
        parts.push(
          hasGrant()
            ? 'Instance tools (query_database, get_schema, propose_database_change, ...) come from the Bytebase ' +
                'instance itself; it did not answer in time, so the list may be a snapshot until it does.'
            : 'Instance tools (query_database, get_schema, propose_database_change, ...) come from the Bytebase ' +
                'instance itself and need the OAuth login (npm run auth).',
        );
        if (!elicitation) parts.push(CONFIRM_IN_CHAT);
      }
      return { ...result, instructions: parts.join('\n\n') };
    });

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools: Tool[] = [];
      const instance = this.instanceEnabled ? await this.instanceTools() : { tools: [] as Tool[], version: undefined };
      if (this.opts.toolSets !== 'instance' && this.opts.nativeAvailable(instance.version)) {
        for (const t of this.native.values()) {
          tools.push({
            name: t.name,
            ...(t.title ? { title: t.title } : {}),
            description: t.description,
            inputSchema: zodToJsonSchema(z.object(t.shape), { strictUnions: true }) as Tool['inputSchema'],
          });
        }
      }
      for (const t of instance.tools) if (!this.native.has(t.name)) tools.push(t);
      return { tools };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: args } = request.params;

      const nativeTool = this.native.get(name);
      if (nativeTool && this.opts.toolSets !== 'instance') {
        if (!this.opts.nativeAvailable(this.upstream?.serverVersion)) {
          return { content: [{ type: 'text', text: this.opts.nativeUnavailableMessage }], isError: true };
        }
        const parsed = z.object(nativeTool.shape).safeParse(args ?? {});
        if (!parsed.success) {
          return { content: [{ type: 'text', text: `Invalid arguments for ${name}: ${parsed.error.message}` }], isError: true };
        }
        return nativeTool.handler(parsed.data);
      }

      if (!this.instanceEnabled || !this.upstream) {
        return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
      }
      if (!hasGrant()) {
        return {
          content: [{ type: 'text', text: `${name} is served by the Bytebase instance and needs the OAuth login first: npm run auth` }],
          isError: true,
        };
      }

      const progressToken = request.params._meta?.progressToken;
      try {
        const result = await this.upstream.callTool(name, args, {
          signal: extra.signal,
          onprogress:
            progressToken === undefined
              ? undefined
              : (p) =>
                  void extra
                    .sendNotification({ method: 'notifications/progress', params: { progressToken, ...p } })
                    .catch(() => undefined),
        });
        if (name === 'reauthorize' && !result.isError) {
          // Bytebase just revoked this grant for every process sharing the
          // token file; drop the dead tokens so nothing keeps presenting them.
          logout();
          await this.upstream.reset();
          result.content = [
            ...(result.content ?? []),
            { type: 'text', text: 'bytebase-mcp: the shared OAuth grant was revoked. Sign in again with: npm run auth' },
          ];
        }
        return result;
      } catch (err) {
        return {
          content: [{ type: 'text', text: `Error calling ${name} on the Bytebase instance: ${(err as Error).message}` }],
          isError: true,
        };
      }
    });
  }

  /** The instance's tools, waiting (bounded) for the session; else the snapshot. */
  private async instanceTools(): Promise<{ tools: Tool[]; version: string | undefined }> {
    const up = this.upstream;
    if (up && hasGrant()) {
      const tools = await withTimeout(
        up.listTools().catch((err) => {
          log(`could not list instance tools: ${(err as Error).message}`);
          return undefined;
        }),
        LIST_WAIT_MS,
      );
      if (tools) return { tools, version: up.serverVersion };
    }
    return { tools: snapshotTools(), version: up?.serverVersion };
  }
}
