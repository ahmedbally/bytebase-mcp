/**
 * The MCP server: native `bytebase_*` tools plus the instance's own tools.
 *
 * Built on the low-level Server rather than McpServer because the tool list
 * has two sources and is computed per request: which native tools exist
 * depends on the connected Bytebase version (compat.ts), on the policy
 * (policy.ts: Bytebase's per-RPC agent classification, the workspace MCP
 * ceiling, the user's opt-ins), and on what the instance's own MCP serves.
 * Instance tools arrive as JSON Schema at run time and are passed through
 * verbatim (`_meta`, annotations, outputSchema included).
 *
 * Client quirks this is shaped around (several clients read tools/list once
 * and ignore tools/list_changed; instructions only travel in the initialize
 * result):
 *   - initialize opens the instance session (bounded wait) and detects the
 *     version, so the first tools/list is already the right one;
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
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

import { hasGrant, logout } from '../auth/oauthtoken.js';
import { log } from '../auth/session.js';
import { type Catalog } from '../core/catalog.js';
import { BytebaseClient } from '../core/client.js';
import { confirmChange, type Elicit } from '../core/confirm.js';
import { compareVersions, isVersion } from '../core/compat.js';
import { packageRoot } from '../core/paths.js';
import {
  callApiTier,
  decide,
  instanceToolTier,
  instanceCallApiRefusal,
  isMutatingMethod,
  normalizeOperation,
  SQL_METHODS,
  tierOf,
  type Tier,
} from '../core/policy.js';
import { type SchemaCache } from '../core/schema.js';
import { type Ceiling, ServerInfo } from '../core/serverinfo.js';
import { assertReadOnly } from '../core/sql.js';
import { ALL_TOOLSETS, type InstanceTools, type ServerConfig, type TextResult, type ToolDef, type Toolset } from '../tools/types.js';
import { Upstream } from './upstream.js';

export type ToolResult = CallToolResult;

export interface HostOptions {
  name: string;
  version: string;
  cfg: ServerConfig;
  client: BytebaseClient;
  info: ServerInfo;
  catalog: Catalog;
  schemas: SchemaCache;
  /** BYTEBASE_TOOLS: which tool sources to offer. */
  sources: 'all' | 'native' | 'instance';
  /** BYTEBASE_TOOLSETS: which native toolsets. */
  toolsets: Set<Toolset>;
  /** Instructions describing the native tools; instance instructions follow. */
  nativeInstructions: string;
  /**
   * Whether native tools can authenticate against this version (>= 3.22 needs
   * an API token). False hides them; their calls answer with `nativeUnavailableMessage`.
   */
  nativeAvailable: (version: string | undefined) => boolean;
  nativeUnavailableMessage: string;
}

const INIT_WAIT_MS = Number(process.env.BYTEBASE_INIT_WAIT_MS ?? 5000);
const LIST_WAIT_MS = Number(process.env.BYTEBASE_LIST_WAIT_MS ?? 10000);

/**
 * Bytebase's rule for clients without form elicitation, restated for when its
 * own instructions could not be fetched in time.
 */
const CONFIRM_IN_CHAT =
  'Before any Bytebase tool that changes data, schema, access or settings, describe the change and get ' +
  "the user's explicit approval in chat first.";

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms).unref())]);
}

export function versionAtLeast(version: string | undefined, major: number, minor: number): boolean {
  if (!isVersion(version)) return false;
  return compareVersions(version, `${major}.${minor}.0`) >= 0;
}

/** Tool list bundled at build time from a Bytebase instance (scripts/sync-tools.mjs). */
function snapshotTools(): Tool[] {
  try {
    const raw = JSON.parse(readFileSync(join(packageRoot(), 'instance-tools.json'), 'utf8')) as { tools: Tool[] };
    return raw.tools ?? [];
  } catch {
    return [];
  }
}

const errorResult = (text: string): TextResult => ({ content: [{ type: 'text', text }], isError: true });

interface Resolved {
  def: ToolDef;
  tier: Tier;
  mutating: boolean;
  /** Who confirms: the host before the handler, the handler itself, or nobody. */
  confirmMode: 'none' | 'preview-or-form' | 'form-only' | 'custom' | 'custom-form-only';
}

export class ToolHost {
  readonly server: Server;
  private readonly native = new Map<string, Resolved>();
  private upstream?: Upstream;
  private elicitation = false;

  constructor(private readonly opts: HostOptions) {
    this.server = new Server(
      { name: opts.name, version: opts.version },
      { capabilities: { tools: { listChanged: true } }, instructions: opts.nativeInstructions },
    );
    this.installHandlers();
  }

  register(defs: ToolDef[]): void {
    for (const def of defs) {
      if (this.native.has(def.name)) throw new Error(`duplicate tool ${def.name}`);
      const required = def.rpcs.filter((r) => !r.startsWith('?'));
      const derived = tierOf(required);
      if (derived === 'never' && !def.tier) {
        // A tool built on a FORBIDDEN/unknown RPC is a bug in this package.
        throw new Error(`tool ${def.name} calls an RPC Bytebase forbids for agents (or one compat.json lacks)`);
      }
      const tier = def.tier ?? (derived as Tier);
      const mutating =
        def.mutating ?? required.some((spec) => spec.split('|').some((m) => isMutatingMethod(m)));
      const needsConfirm = def.confirm !== 'none' && mutating && (tier === 'write' || tier === 'admin');
      const confirmMode: Resolved['confirmMode'] =
        def.confirm === 'custom' || def.confirm === 'custom-form-only'
          ? def.confirm
          : !needsConfirm
            ? 'none'
            : def.confirm === 'form-only'
              ? 'form-only'
              : 'preview-or-form';
      this.native.set(def.name, { def, tier, mutating, confirmMode });
    }
  }

  private get instanceEnabled(): boolean {
    return this.opts.sources !== 'native';
  }

  private get nativeEnabled(): boolean {
    return this.opts.sources !== 'instance';
  }

  /** Why a native tool cannot run now, or undefined when it can. */
  private async refusal(r: Resolved, ceiling: Ceiling): Promise<string | undefined> {
    const { info, client } = this.opts;
    if (!this.opts.nativeAvailable(info.version)) return this.opts.nativeUnavailableMessage;
    for (const spec of r.def.rpcs) {
      if (spec.startsWith('?')) continue;
      const alternatives = spec.split('|');
      if (!client.availability.pick(alternatives)) {
        return `${r.def.name} is not available: ${client.availability.whyMissing(alternatives)}`;
      }
    }
    if (r.def.always) return undefined;
    const d = decide(r.tier, r.mutating, ceiling, this.opts.cfg);
    return d.ok ? undefined : d.reason;
  }

  private instanceTool(name: string): string | undefined {
    const tier = instanceToolTier(name);
    if (tier === 'always') return undefined;
    // Bytebase applies the ceiling and its confirmations server-side; this adds
    // the package's own default (read-only unless the user allowed changes).
    const d = decide(tier, true, 'NONE', this.opts.cfg);
    return d.ok ? undefined : d.reason;
  }

  private installHandlers(): void {
    const server = this.server;
    const original = (server as unknown as { _oninitialize(r: unknown): Promise<InitializeResult> })._oninitialize.bind(server);

    server.setRequestHandler(InitializeRequestSchema, async (request) => {
      const result = await original(request);
      const caps = request.params.capabilities;
      // Bytebase's own test (declaresFormElicitation): an empty elicitation
      // object means form; otherwise form must be listed.
      this.elicitation = Boolean(caps.elicitation && (Object.keys(caps.elicitation).length === 0 || 'form' in caps.elicitation));
      const detecting = withTimeout(this.opts.info.detect().catch(() => undefined), INIT_WAIT_MS);

      let instanceInstructions: string | undefined;
      if (this.instanceEnabled) {
        // A repeated initialize replaces the session; don't leak the old one.
        await this.upstream?.reset();
        this.upstream = new Upstream({
          downstream: server,
          elicitation: this.elicitation,
          clientInfo: { name: this.opts.name, version: this.opts.version },
          onToolsChanged: () => void server.sendToolListChanged().catch(() => undefined),
        });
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
          if (connected) {
            instanceInstructions = up.instructions;
            this.opts.info.setVersion(up.serverVersion);
          }
        }
      }
      await detecting;

      const parts = this.nativeEnabled ? [this.opts.nativeInstructions] : [];
      if (this.instanceEnabled) {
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
        }
      }
      if (!this.elicitation) parts.push(CONFIRM_IN_CHAT);
      return { ...result, instructions: parts.join('\n\n') };
    });

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools: Tool[] = [];
      const instance = this.instanceEnabled ? await this.instanceTools() : [];
      const instanceNames = new Set(instance.map((t) => t.name));
      if (this.nativeEnabled) {
        await withTimeout(this.opts.info.detect().catch(() => undefined), LIST_WAIT_MS);
        const ceiling = await this.opts.info.getCeiling().catch(() => 'NONE' as Ceiling);
        for (const r of this.native.values()) {
          if (!this.opts.toolsets.has(r.def.toolset)) continue;
          if (r.def.coveredByInstance && instanceNames.has(r.def.coveredByInstance) && !this.instanceTool(r.def.coveredByInstance)) {
            // The instance serves it, governed by Bytebase: list that one. A
            // direct call still runs the native tool, with the same guards.
            continue;
          }
          if (await this.refusal(r, ceiling)) continue;
          tools.push(this.describe(r));
        }
      }
      for (const t of instance) {
        if (this.native.has(t.name) || this.instanceTool(t.name)) continue;
        tools.push(t);
      }
      return { tools };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name } = request.params;
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      const progressToken = request.params._meta?.progressToken;
      const progress = (p: number, total?: number, message?: string) => {
        if (progressToken === undefined) return;
        void extra
          .sendNotification({
            method: 'notifications/progress',
            params: { progressToken, progress: p, ...(total !== undefined ? { total } : {}), ...(message ? { message } : {}) },
          })
          .catch(() => undefined);
      };

      const r = this.native.get(name);
      if (r && this.nativeEnabled) {
        if (!this.opts.toolsets.has(r.def.toolset)) {
          return errorResult(`${name} is in the "${r.def.toolset}" toolset, which is not enabled (BYTEBASE_TOOLSETS).`);
        }
        const ceiling = await this.opts.info.getCeiling().catch(() => 'NONE' as Ceiling);
        const why = await this.refusal(r, ceiling);
        if (why) return errorResult(why);
        const shape = this.takesToken(r) ? { ...r.def.input, confirm_token: z.string().optional() } : r.def.input;
        const parsed = z.object(shape).safeParse(args);
        if (!parsed.success) return errorResult(`Invalid arguments for ${name}: ${parsed.error.message}`);

        const elicit: Elicit | undefined = this.elicitation
          ? (params) => this.server.elicitInput(params as never, { signal: extra.signal, timeout: 30 * 60_000 }) as never
          : undefined;
        const formOnly = r.confirmMode === 'form-only' || r.confirmMode === 'custom-form-only';
        const confirm = (summary: string, bind?: unknown) =>
          confirmChange({
            tool: name,
            args: bind === undefined ? args : { ...args, __bound: bind },
            summary,
            elicit,
            mode: formOnly ? 'form-only' : 'preview-or-form',
          });

        if (r.confirmMode === 'preview-or-form' || r.confirmMode === 'form-only') {
          const summary = `${r.def.title}\n${JSON.stringify(Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'confirm_token')), null, 2)}`;
          const outcome = await confirm(summary);
          if (!outcome.ok) return { content: [{ type: 'text', text: outcome.text }], isError: !/^PREVIEW/.test(outcome.text) };
        }
        try {
          const { confirm_token: _t, ...clean } = parsed.data as Record<string, unknown>;
          return await r.def.handler(clean, {
            client: this.opts.client,
            info: this.opts.info,
            catalog: this.opts.catalog,
            schemas: this.opts.schemas,
            cfg: this.opts.cfg,
            signal: extra.signal,
            progress,
            elicit,
            instance: this.instanceApi(extra.signal),
            confirm,
          });
        } catch (err) {
          return errorResult(`Error: ${(err as Error).message}`);
        }
      }

      if (!this.instanceEnabled || !this.upstream) return errorResult(`Unknown tool: ${name}`);
      const blocked = this.instanceTool(name);
      if (blocked) return errorResult(blocked);
      if (name === 'query_database' && !this.opts.cfg.allowWriteSql) {
        const guard = assertReadOnly(String(args.statement ?? ''));
        if (!guard.ok) return errorResult(`Read-only mode (BYTEBASE_ALLOW_WRITE is off): ${guard.reason}`);
      }
      if (name === 'call_api') {
        // Bytebase gates call_api by the operation's class and its ceiling; this
        // adds the package defaults: changes/admin opt-ins and the SQL guard.
        const operation = normalizeOperation(args.operationId);
        const tier = callApiTier(operation);
        if (tier === 'never') return errorResult(`${operation || 'That operation'} is not available to agents.`);
        const ungoverned = instanceCallApiRefusal(operation, this.opts.info.version ?? this.upstream.serverVersion);
        if (ungoverned) return errorResult(ungoverned);
        const d = decide(tier, isMutatingMethod(operation), 'NONE', this.opts.cfg);
        if (!d.ok) return errorResult(d.reason);
        if (SQL_METHODS.has(operation) && !this.opts.cfg.allowWriteSql) {
          const body = (args.body ?? {}) as Record<string, unknown>;
          const guard = assertReadOnly(String(body.statement ?? ''));
          if (!guard.ok) return errorResult(`Read-only mode (BYTEBASE_ALLOW_WRITE is off): ${guard.reason}`);
        }
      }
      if (!hasGrant()) {
        return errorResult(`${name} is served by the Bytebase instance and needs the OAuth login first: npm run auth`);
      }
      try {
        const result = await this.upstream.callTool(name, args, {
          signal: extra.signal,
          onprogress: progressToken === undefined ? undefined : (p) => progress(p.progress, p.total, p.message),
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
        return errorResult(`Error calling ${name} on the Bytebase instance: ${(err as Error).message}`);
      }
    });
  }

  private takesToken(r: Resolved): boolean {
    return (r.confirmMode === 'preview-or-form' || r.confirmMode === 'custom') && !('confirm_token' in r.def.input);
  }

  private describe(r: Resolved): Tool {
    const shape = this.takesToken(r)
      ? {
          ...r.def.input,
          confirm_token: z
            .string()
            .optional()
            .describe('Returned by a first call that previews the change; pass it to run the change after the user approves.'),
        }
      : r.def.input;
    const readOnly = !r.mutating || r.tier === 'read';
    return {
      name: r.def.name,
      title: r.def.title,
      description: r.def.description,
      inputSchema: zodToJsonSchema(z.object(shape), { strictUnions: true }) as Tool['inputSchema'],
      annotations: {
        title: r.def.title,
        readOnlyHint: readOnly,
        destructiveHint: !readOnly && (r.tier === 'write' || r.tier === 'admin'),
        openWorldHint: false,
      },
    };
  }

  /** Lets composite tools use the instance's governed tools as steps. */
  private instanceApi(signal: AbortSignal): InstanceTools | undefined {
    const up = this.upstream;
    if (!up || !hasGrant()) return undefined;
    return {
      has: (name) => up.knows(name) && !this.instanceTool(name),
      call: async (name, args) => {
        const blocked = this.instanceTool(name);
        if (blocked) return errorResult(blocked);
        return (await up.callTool(name, args, { signal })) as TextResult;
      },
    };
  }

  /** The instance's tools, waiting (bounded) for the session; else the snapshot. */
  private async instanceTools(): Promise<Tool[]> {
    const up = this.upstream;
    if (up && hasGrant()) {
      const tools = await withTimeout(
        up.listTools().catch((err) => {
          log(`could not list instance tools: ${(err as Error).message}`);
          return undefined;
        }),
        LIST_WAIT_MS,
      );
      if (tools) {
        this.opts.info.setVersion(up.serverVersion);
        return tools;
      }
    }
    return snapshotTools();
  }
}

export { ALL_TOOLSETS };
