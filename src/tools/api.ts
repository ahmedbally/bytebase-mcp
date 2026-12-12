/**
 * The whole Bytebase API, for anything the dedicated tools don't cover.
 *
 * bytebase_api_search lists the operations the connected version actually has
 * (data/compat.json, built from the protos of every release), with their
 * request fields and what the policy allows. bytebase_api_call runs one.
 *
 * The policy is per operation, by Bytebase's own agent classification:
 * READ runs; WRITE needs BYTEBASE_ALLOW_CHANGES and a confirmed preview;
 * EXCLUDED (administration) needs BYTEBASE_ALLOW_ADMIN; FORBIDDEN never.
 * SQL goes through the same read-only guard as bytebase_query. Operations
 * Bytebase's /mcp only accepts in a restricted shape, or only with a signed
 * user confirmation, are refused here and point to the tool that governs them.
 */

import { z } from 'zod';

import { allRpcs, classOf, rpcInfo, type MethodClass } from '../core/compat.js';
import { decide, isMutatingMethod, tierOf } from '../core/policy.js';
import { assertReadOnly } from '../core/sql.js';
import { defineTool, fail, ok, type ServerConfig, type ToolDef } from './types.js';

/**
 * Bytebase's /mcp checks the request shape of these (approval decisions need a
 * signed user confirmation; the others accept only a narrow sub-shape). A
 * token outside /mcp skips those checks, so they are not offered generically.
 */
const SHAPE_GATED: Record<string, string> = {
  'IssueService/ApproveIssue': 'bytebase_decide_issue (needs the user to confirm in a form)',
  'IssueService/RejectIssue': 'bytebase_decide_issue (needs the user to confirm in a form)',
  'ProjectService/UpdateProject': 'the Bytebase UI (or bytebase_set_jit_access for just-in-time access)',
  'OrgPolicyService/UpdatePolicy': 'the Bytebase UI (or the masking exemption tools)',
  'SettingService/UpdateSetting': 'the Bytebase UI',
  'InstanceService/CreateInstance': 'the Bytebase UI',
  'WorkloadIdentityService/CreateWorkloadIdentity': 'the Bytebase UI',
  'ProjectService/SetIamPolicy': 'bytebase_grant_role / the Bytebase UI',
  'WorkspaceService/SetIamPolicy': 'the Bytebase UI',
};

const SQL_METHODS = new Set(['SQLService/Query', 'SQLService/Export', 'SQLService/AdminExecute']);

function normalize(op: string): string {
  return op.trim().replace(/^\/?(bytebase\.v1\.)?/, '').replace(/^\//, '');
}

function allowedText(method: string, cls: MethodClass | undefined, cfg: ServerConfig): string {
  if (SHAPE_GATED[method]) return `no (use ${SHAPE_GATED[method]})`;
  const tier = tierOf([method]);
  if (tier === 'never') return 'no (Bytebase forbids it for agents)';
  const d = decide(tier, isMutatingMethod(method), 'NONE', cfg);
  if (!d.ok) return `no (${cls === 'EXCLUDED' ? 'set BYTEBASE_ALLOW_ADMIN' : 'set BYTEBASE_ALLOW_CHANGES'})`;
  return isMutatingMethod(method) ? 'yes, with a confirmed preview' : 'yes';
}

export function apiTools(cfg: ServerConfig): ToolDef[] {
  const apiSearch = defineTool({
    name: 'bytebase_api_search',
    title: 'Bytebase: search the API',
    toolset: 'core',
    rpcs: [],
    tier: 'read',
    description:
      'Find Bytebase API operations this server version has, by keyword (e.g. "changelog", "masking", "rollout"). ' +
      'Returns operation ids for bytebase_api_call with their request fields, Bytebase\'s agent class and whether this ' +
      'server allows calling them. Prefer the dedicated bytebase_* tools when one fits.',
    input: {
      query: z.string().describe('Words to match against operation names and docs, e.g. "list changelogs".'),
      operation: z.string().optional().describe('Exact operation id ("ChangelogService/ListChangelogs") for its full request fields.'),
      limit: z.number().int().min(1).max(50).optional(),
    },
    handler: async ({ query, operation, limit }: { query: string; operation?: string; limit?: number }, ctx) => {
      const avail = ctx.client.availability;
      if (operation) {
        const m = normalize(operation);
        const info = rpcInfo(m);
        if (!info) return fail(`Unknown operation ${m}.`);
        return ok({
          operation: m,
          availableHere: avail.has(m),
          versions: info.in,
          class: info.cls ?? 'unclassified',
          allowed: allowedText(m, info.cls, cfg),
          permission: info.perm,
          doc: info.doc,
          request: info.req,
          fields: info.fields,
          ...(info.moved ? { movedTo: info.moved } : {}),
        });
      }
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      const scored = allRpcs()
        .filter(([m]) => avail.has(m))
        .map(([m, info]) => {
          const hay = `${m} ${info.doc ?? ''}`.toLowerCase();
          const name = m.toLowerCase();
          const score = words.reduce((s, w) => s + (name.includes(w) ? 3 : hay.includes(w) ? 1 : 0), 0);
          return { m, info, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || a.m.localeCompare(b.m))
        .slice(0, limit ?? 15);
      return ok({
        serverVersion: ctx.info.version ?? 'unknown',
        results: scored.map(({ m, info }) => ({
          operation: m,
          class: info.cls ?? 'unclassified',
          allowed: allowedText(m, info.cls, cfg),
          doc: info.doc?.slice(0, 200),
          fields: info.fields.map((f) => `${f.name}${f.required ? '*' : ''}: ${f.type}`).join(', '),
        })),
      });
    },
  });

  const apiCall = defineTool({
    name: 'bytebase_api_call',
    title: 'Bytebase: call an API operation',
    toolset: 'core',
    rpcs: [],
    tier: 'read',
    mutating: false, // decided per operation below
    confirm: 'none',
    description:
      'Call one Bytebase API operation (find it with bytebase_api_search first). Reads run directly; changes are ' +
      'previewed and need the user\'s approval, and only when this server allows changes. Body is the request ' +
      'message as JSON with camelCase fields.',
    input: {
      operation: z.string().describe('Operation id, e.g. "ChangelogService/ListChangelogs".'),
      body: z.record(z.unknown()).optional().describe('Request message as JSON (camelCase field names).'),
      confirm_token: z.string().optional().describe('From the preview of a change, after the user approves it.'),
    },
    handler: async (
      { operation, body, confirm_token }: { operation: string; body?: Record<string, unknown>; confirm_token?: string },
      ctx,
    ) => {
      const method = normalize(operation);
      if (!rpcInfo(method)) return fail(`Unknown operation ${method}. Use bytebase_api_search.`);
      if (SHAPE_GATED[method]) return fail(`${method} is not available through bytebase_api_call; use ${SHAPE_GATED[method]}.`);
      if (!ctx.client.availability.has(method)) {
        return fail(ctx.client.availability.whyMissing([method]));
      }
      const tier = tierOf([method]);
      if (tier === 'never') return fail(`${method} is ${classOf(method) ?? 'unclassified'}: Bytebase does not allow agents to call it.`);
      const mutating = isMutatingMethod(method);
      const decision = decide(tier, mutating, await ctx.info.getCeiling(), cfg);
      if (!decision.ok) return fail(decision.reason);

      if (SQL_METHODS.has(method) && !cfg.allowWriteSql) {
        const guard = assertReadOnly(String(body?.statement ?? ''));
        if (!guard.ok) return fail(`Read-only mode (BYTEBASE_ALLOW_WRITE is off): ${guard.reason}`);
      }
      if (mutating && tier !== 'read') {
        void confirm_token; // checked by ctx.confirm against the exact arguments
        const outcome = await ctx.confirm(`Call ${method} with:\n${JSON.stringify(body ?? {}, null, 2)}`);
        if (!outcome.ok) return { content: [{ type: 'text', text: outcome.text }], isError: !outcome.text.startsWith('PREVIEW') };
      }
      return ok(await ctx.client.rpc(method, body ?? {}));
    },
  });

  return [apiSearch, apiCall];
}
