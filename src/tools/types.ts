/**
 * The shape of a native tool, and what its handler gets.
 *
 * A tool names the RPCs it calls (`rpcs`). From them the host derives:
 *   - its tier (policy.ts) — so the write/admin gate follows Bytebase's own
 *     classification instead of a hand label that could drift;
 *   - whether this server's version can run it (compat.ts) — tools whose RPCs
 *     the version lacks are hidden, and say which release adds them.
 * `rpcs` syntax: "Service/Method"; alternatives across versions "A|B" (first
 * one the server has wins, see BytebaseClient.call); "?Service/Method" is
 * optional — used when present, not required for the tool to be offered.
 */

import type { ZodRawShape } from 'zod';

import type { Catalog } from '../core/catalog.js';
import type { BytebaseClient } from '../core/client.js';
import type { Elicit } from '../core/confirm.js';
import type { PolicyConfig, Tier } from '../core/policy.js';
import type { SchemaCache } from '../core/schema.js';
import type { ServerInfo } from '../core/serverinfo.js';

export type Toolset =
  | 'core'
  | 'changes'
  | 'rollout'
  | 'review'
  | 'schema'
  | 'releases'
  | 'sql'
  | 'access'
  | 'admin'
  | 'audit';

export const DEFAULT_TOOLSETS: Toolset[] = ['core', 'changes', 'schema'];
export const ALL_TOOLSETS: Toolset[] = ['core', 'changes', 'rollout', 'review', 'schema', 'releases', 'sql', 'access', 'admin', 'audit'];

export interface TextResult {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface ServerConfig extends PolicyConfig {
  baseUrl: string;
  defaultLimit: number;
  maxLimit: number;
}

/** A call into the instance's own MCP tools (>= 3.20), when connected. */
export interface InstanceTools {
  has(name: string): boolean;
  call(name: string, args: Record<string, unknown>): Promise<TextResult>;
}

export interface ToolContext {
  client: BytebaseClient;
  info: ServerInfo;
  catalog: Catalog;
  schemas: SchemaCache;
  cfg: ServerConfig;
  signal: AbortSignal;
  /** Progress notification to the client (no-op if it did not ask for progress). */
  progress: (progress: number, total?: number, message?: string) => void;
  /** Form elicitation, when the client supports it. */
  elicit?: Elicit;
  instance?: InstanceTools;
  /**
   * Asks the user to confirm a change (form, or preview + confirm_token).
   * `bind` is extra state the confirmation must match (e.g. resolved task
   * names), so a token issued for one preview cannot run a different change.
   */
  confirm: (summary: string, bind?: unknown) => Promise<{ ok: true } | { ok: false; text: string }>;
}

export interface ToolDef<A = any> {
  name: string;
  title: string;
  description: string;
  toolset: Toolset;
  input: ZodRawShape;
  rpcs: string[];
  /** Overrides the derived tier (e.g. 'draft' for plan drafting). */
  tier?: Tier;
  /** Overrides the derived "does this change something" (drives confirmation). */
  mutating?: boolean;
  /**
   * How a change is confirmed. 'auto' (default for changes): the host previews
   * the arguments before the handler runs. 'form-only': same, but refused
   * without form elicitation (approve/reject, as Bytebase does). 'custom' /
   * 'custom-form-only': the handler calls ctx.confirm itself with a precise
   * preview (e.g. the exact tasks it resolved). 'none': no confirmation.
   */
  confirm?: 'auto' | 'form-only' | 'custom' | 'custom-form-only' | 'none';
  /** Hidden when the instance's own MCP serves this tool (Bytebase governs it there). */
  coveredByInstance?: string;
  /** Offered even when the workspace MCP ceiling is DISABLED (identity check). */
  always?: boolean;
  handler: (args: A, ctx: ToolContext) => Promise<TextResult>;
}

export const defineTool = <A>(def: ToolDef<A>): ToolDef<A> => def;

export const ok = (data: unknown): TextResult => ({
  content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }],
});

export const fail = (err: unknown): TextResult => ({
  content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
  isError: true,
});

/** Resource-name helpers shared by tool modules. */
export const ISSUE_NAME_RE = /^projects\/[^/]+\/issues\/\d+$/;
export const PLAN_NAME_RE = /^projects\/[^/]+\/plans\/[^/]+$/;
export const ROLLOUT_NAME_RE = /^projects\/[^/]+\/rollouts\/[^/]+$/;

/** "projects/x/issues/12" | "x/12" | "x#12" -> projects/x/issues/12. */
export function issueName(ref: string, project?: string): string {
  if (ISSUE_NAME_RE.test(ref)) return ref;
  const m = /^(?:projects\/)?([^/#\s]+)[/#](\d+)$/.exec(ref.trim());
  if (m) return `projects/${m[1]}/issues/${m[2]}`;
  if (/^\d+$/.test(ref.trim()) && project) return `projects/${project.replace(/^projects\//, '')}/issues/${ref.trim()}`;
  throw new Error(`"${ref}" is not an issue reference. Use projects/<project>/issues/<n>, <project>/<n>, or a number with project.`);
}

export function projectOf(resource: string): string {
  const m = /^(projects\/[^/]+)/.exec(resource);
  if (!m) throw new Error(`"${resource}" is not a project-scoped resource name`);
  return m[1]!;
}
