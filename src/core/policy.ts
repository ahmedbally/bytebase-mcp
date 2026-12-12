/**
 * What an agent may do through this server.
 *
 * Bytebase classifies every RPC for agents (mcp_method_class): READ, WRITE,
 * EXCLUDED (workspace administration) and FORBIDDEN (breaks the agent
 * boundary, e.g. minting credentials). Its own /mcp enforces that, plus the
 * workspace MCP ceiling. Native tools may run on a token that bypasses /mcp
 * (service account, browser session, or any token on Bytebase < 3.22), so the
 * same rules are applied here, never wider than what Bytebase allows agents,
 * except where the user explicitly opts in:
 *
 *   tier    from the RPCs a tool calls          needs
 *   read    READ only                           —
 *   draft   plan/issue drafting (reviewed by    workspace ceiling not READ_ONLY
 *           humans before anything runs)
 *   write   WRITE                               BYTEBASE_ALLOW_CHANGES + ceiling READ_WRITE/none
 *   admin   EXCLUDED                            BYTEBASE_ALLOW_ADMIN (+ CHANGES to mutate)
 *   never   FORBIDDEN or unclassified           —
 *
 * A DISABLED ceiling turns every tool off but whoami: the workspace said no agents.
 */

import { classOf, compareVersions, type MethodClass } from './compat.js';
import type { Ceiling } from './serverinfo.js';

export type Tier = 'read' | 'draft' | 'write' | 'admin';

export interface PolicyConfig {
  /** BYTEBASE_ALLOW_WRITE: write SQL in bytebase_query / query_database (0.2 meaning). */
  allowWriteSql: boolean;
  /** BYTEBASE_ALLOW_CHANGES: WRITE-class operations (run rollouts, approve, edit access...). */
  allowChanges: boolean;
  /** BYTEBASE_ALLOW_ADMIN: EXCLUDED-class operations (workspace administration). */
  allowAdmin: boolean;
}

const TRUE = /^(1|true|yes)$/i;

export function policyFromEnv(env: NodeJS.ProcessEnv = process.env): PolicyConfig {
  return {
    allowWriteSql: TRUE.test(env.BYTEBASE_ALLOW_WRITE ?? ''),
    allowChanges: TRUE.test(env.BYTEBASE_ALLOW_CHANGES ?? ''),
    allowAdmin: TRUE.test(env.BYTEBASE_ALLOW_ADMIN ?? ''),
  };
}

/**
 * Bytebase follows Google's API design: Get/List/Search/BatchGet methods only
 * read. Anything else of a non-READ class counts as a change. READ-class
 * methods (by Bytebase's own classification) never do.
 */
const READ_VERB = /^(Get|List|Search|BatchGet)[A-Z]/;

export function isMutatingMethod(method: string): boolean {
  if (classOf(method) === 'READ') return false;
  return !READ_VERB.test(method.split('/')[1] ?? '');
}

/**
 * Bytebase's /mcp checks the request shape of these (approval decisions need a
 * signed user confirmation; the others accept only a narrow sub-shape). A
 * token outside /mcp skips those checks, so they are not offered generically.
 */
export const SHAPE_GATED: Record<string, string> = {
  'IssueService/ApproveIssue': 'bytebase_decide_issue (needs the user to confirm in a form)',
  'IssueService/RejectIssue': 'bytebase_decide_issue (needs the user to confirm in a form)',
  'ProjectService/UpdateProject': 'the Bytebase UI (or bytebase_set_jit_access for just-in-time access)',
  'OrgPolicyService/UpdatePolicy': 'the Bytebase UI (or bytebase_grant_masking_exemption / bytebase_set_jit_access)',
  'SettingService/UpdateSetting': 'the Bytebase UI',
  'InstanceService/CreateInstance': 'the Bytebase UI',
  'WorkloadIdentityService/CreateWorkloadIdentity': 'the Bytebase UI',
  'ProjectService/SetIamPolicy': 'the Bytebase UI',
  'WorkspaceService/SetIamPolicy': 'the Bytebase UI',
};

/** The SQL-executing methods: their statement goes through the read-only guard. */
export const SQL_METHODS = new Set(['SQLService/Query', 'SQLService/Export', 'SQLService/AdminExecute']);

export function normalizeOperation(op: unknown): string {
  return typeof op === 'string' ? op.trim().replace(/^\/?(bytebase\.v1\.)?/, '').replace(/^\//, '') : '';
}

/** The tier a set of RPCs requires, or 'never'. Alternatives ("A|B") count by their strictest. */
export function tierOf(rpcs: string[]): Tier | 'never' {
  let tier: Tier = 'read';
  for (const spec of rpcs) {
    for (const m of spec.replace(/^\?/, '').split('|')) {
      const cls: MethodClass | undefined = classOf(m);
      if (!cls || cls === 'FORBIDDEN') return 'never';
      if (cls === 'EXCLUDED') tier = 'admin';
      else if (cls === 'WRITE' && tier !== 'admin') tier = 'write';
    }
  }
  return tier;
}

export type Decision = { ok: true } | { ok: false; reason: string };

/**
 * Whether a tool of this tier may run now. `mutating` distinguishes an admin
 * read (e.g. listing users) from an admin change.
 */
export function decide(tier: Tier, mutating: boolean, ceiling: Ceiling, cfg: PolicyConfig): Decision {
  if (ceiling === 'DISABLED') {
    return { ok: false, reason: 'MCP is disabled in this Bytebase workspace (Integration > MCP > Access policy).' };
  }
  const readOnlyCeiling = ceiling === 'READ_ONLY';
  const ceilingNote =
    'the workspace MCP ceiling is READ_ONLY (Integration > MCP > Access policy); a workspace admin can raise it.';
  switch (tier) {
    case 'read':
      return { ok: true };
    case 'draft':
      return readOnlyCeiling ? { ok: false, reason: `Drafting changes is off: ${ceilingNote}` } : { ok: true };
    case 'write':
      if (!cfg.allowChanges) {
        return { ok: false, reason: 'Changes are off. Set BYTEBASE_ALLOW_CHANGES=true to allow them (each change is confirmed).' };
      }
      return readOnlyCeiling ? { ok: false, reason: `Changes are off: ${ceilingNote}` } : { ok: true };
    case 'admin':
      if (!cfg.allowAdmin) {
        return {
          ok: false,
          reason:
            'This is workspace administration, which Bytebase does not serve to agents by default. ' +
            'Set BYTEBASE_ALLOW_ADMIN=true to allow it for this server.',
        };
      }
      if (!mutating) return { ok: true };
      if (!cfg.allowChanges) {
        return { ok: false, reason: 'Admin changes also need BYTEBASE_ALLOW_CHANGES=true.' };
      }
      return readOnlyCeiling ? { ok: false, reason: `Admin changes are off: ${ceilingNote}` } : { ok: true };
  }
}

// ---------------------------------------------------------- instance tools

/**
 * The instance's own tools carry no annotations; their tiers by name. Bytebase
 * enforces its ceiling and confirmations on them server-side; this layer adds
 * the package's own default (read-only unless changes are allowed). Unknown
 * (newer) instance tools count as write.
 */
const INSTANCE_TOOL_TIER: Record<string, Tier | 'always'> = {
  get_schema: 'read',
  search_api: 'read',
  get_skill: 'read',
  get_gitops_workflow: 'read',
  query_database: 'read', // statement-checked below
  call_api: 'read', // operation-checked below
  reauthorize: 'always',
  propose_database_change: 'draft',
  request_access_grant: 'write',
  decide_issue: 'write',
  grant_masking_exemption: 'write',
  revoke_masking_exemption: 'write',
  set_just_in_time_access: 'write',
  administer_workspace: 'admin',
};

export function instanceToolTier(name: string): Tier | 'always' {
  return INSTANCE_TOOL_TIER[name] ?? 'write';
}

/** The tier a call_api operation needs (by Bytebase's class of that RPC). */
/**
 * Whether the instance's call_api may run this operation here. Before 3.22 the
 * instance's /mcp has no per-RPC gating and no signed confirmations, so only
 * READ operations go through it (changes go through bytebase_api_call, which
 * previews them); shape-gated operations never go through it on such versions.
 */
export function instanceCallApiRefusal(operation: string, serverVersion: string | undefined): string | undefined {
  const governed = Boolean(serverVersion && /^v?\d/.test(serverVersion) && compareVersions(serverVersion, '3.22.0') >= 0);
  if (governed) return undefined;
  if (SHAPE_GATED[operation]) return `${operation} is not available through call_api on this Bytebase version; use ${SHAPE_GATED[operation]}.`;
  if (classOf(operation) !== 'READ') {
    return `This Bytebase version does not gate call_api for agents, so only read operations go through it. Use bytebase_api_call for ${operation} (it previews the change).`;
  }
  return undefined;
}

export function callApiTier(operationId: unknown): Tier | 'never' {
  const method = normalizeOperation(operationId);
  return method ? tierOf([method]) : 'never';
}
