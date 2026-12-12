/**
 * Access: who can reach a database, just-in-time access grants, and data
 * masking exemptions. Opt-in toolset (BYTEBASE_TOOLSETS=+access).
 *
 * The writes follow Bytebase's own MCP tools (backend/api/mcp/tool_jit.go,
 * tool_exemption.go, tool_access_request.go) request for request, including
 * their restrictions: JIT changes only `allowJustInTimeAccess`; exemptions only
 * touch the masking-exemption policy; access requests go through Bytebase's
 * approval flow. Like Bytebase, JIT and exemption changes need the user to
 * confirm in a form. Access grants and masking are Enterprise features:
 * Bytebase answers PermissionDenied on other plans, which is passed through.
 */

import { z } from 'zod';

import { BytebaseError } from '../core/client.js';
import { issueUrl } from '../core/issues.js';
import { assertReadOnly } from '../core/sql.js';
import { oneLine } from './review.js';
import { defineTool, fail, ok, type ServerConfig, type ToolContext, type ToolDef } from './types.js';

type Binding = { role?: string; members?: string[]; condition?: { expression?: string; title?: string; description?: string } };
type Policy = { bindings?: Binding[]; etag?: string };

const QUERY_PERMS = ['bb.sql.select'];
const EXPORT_PERMS = ['bb.sql.export'];
const CHANGE_PERMS = ['bb.plans.create', 'bb.issues.create'];

async function rolePermissions(ctx: ToolContext): Promise<Map<string, string[]>> {
  const res = await ctx.client.rpc<{ roles?: { name: string; permissions?: string[] }[] }>('RoleService/ListRoles', {});
  return new Map((res.roles ?? []).map((r) => [r.name, r.permissions ?? []]));
}

async function groupMembers(ctx: ToolContext, group: string): Promise<string[]> {
  const name = group.startsWith('group:') ? `groups/${group.slice(6)}` : group;
  const g = await ctx.client.rpc<{ members?: { member?: string }[] }>('GroupService/GetGroup', { name }).catch(() => undefined);
  return (g?.members ?? []).map((m) => m.member ?? '').filter(Boolean);
}

/** Does a binding condition (CEL) mention a database other than this one? */
function conditionExcludes(expr: string | undefined, instanceId: string, dbName: string): boolean {
  if (!expr) return false;
  const names = [...expr.matchAll(/resource\.database\s*(?:==|in)\s*(\[[^\]]*\]|"[^"]*")/g)].map((m) => m[1]!);
  if (!names.length) return false;
  const full = `instances/${instanceId}/databases/${dbName}`;
  return !names.some((n) => n.includes(`"${full}"`));
}

/** Exactly the CEL Bytebase's grant_masking_exemption builds (tool_exemption.go condition()). */
export function exemptionCondition(o: {
  expireTime?: string;
  database?: string;
  schema?: string;
  table?: string;
  columns?: string[];
}): string {
  const q = (s: string) => JSON.stringify(s);
  const parts: string[] = [];
  if (o.expireTime) parts.push(`request.time < timestamp(${q(new Date(o.expireTime).toISOString())})`);
  if (o.database) {
    const m = /(?:^|\/)instances\/([^/]+)\/databases\/([^/]+)$/.exec(o.database);
    if (!m) throw new Error(`"${o.database}" is not a database resource name (instances/<i>/databases/<d>).`);
    let scope = `resource.instance_id == ${q(m[1]!)} && resource.database_name == ${q(m[2]!)}`;
    if (o.schema) scope += ` && resource.schema_name == ${q(o.schema)}`;
    if (o.table) scope += ` && resource.table_name == ${q(o.table)}`;
    if (o.columns?.length === 1) scope += ` && resource.column_name == ${q(o.columns[0]!)}`;
    else if (o.columns && o.columns.length > 1) scope += ` && resource.column_name in [${o.columns.map(q).join(', ')}]`;
    parts.push(parts.length ? `(${scope})` : scope);
  }
  return parts.join(' && ');
}

const MEMBER_RE = /^(user|group|serviceAccount|workloadIdentity):[A-Za-z0-9._%+@-]+$/;

type Exemption = { members?: string[]; condition?: { expression?: string; description?: string } };

async function readExemptions(ctx: ToolContext, project: string): Promise<{ name: string; exemptions: Exemption[] }> {
  const name = `${project}/policies/masking_exemption`;
  try {
    const p = await ctx.client.rpc<{ maskingExemptionPolicy?: { exemptions?: Exemption[] } }>('OrgPolicyService/GetPolicy', { name });
    return { name, exemptions: p.maskingExemptionPolicy?.exemptions ?? [] };
  } catch (err) {
    if (err instanceof BytebaseError && (err.httpStatus === 404 || err.code === 'not_found')) return { name, exemptions: [] };
    throw err;
  }
}

/** Fingerprint of the policy as read, to refuse a write if it changed after the user confirmed. */
const fingerprint = (e: Exemption[]) => JSON.stringify(e.map((x) => [x.members ?? [], x.condition?.expression ?? '', x.condition?.description ?? '']));

/** Re-read just before writing; refuse if someone changed the policy since the preview. */
async function rereadUnchanged(ctx: ToolContext, project: string, seen: Exemption[]): Promise<Exemption[] | undefined> {
  const fresh = await readExemptions(ctx, project);
  return fingerprint(fresh.exemptions) === fingerprint(seen) ? fresh.exemptions : undefined;
}

async function writeExemptions(ctx: ToolContext, name: string, exemptions: Exemption[]) {
  return ctx.client.rpc('OrgPolicyService/UpdatePolicy', {
    policy: { name, type: 'MASKING_EXEMPTION', maskingExemptionPolicy: { exemptions } },
    updateMask: 'maskingExemptionPolicy',
    allowMissing: true,
  });
}

export function accessTools(cfg: ServerConfig): ToolDef[] {
  const whoCanAccess = defineTool({
    name: 'bytebase_who_can_access',
    title: 'Bytebase: who can access a database',
    toolset: 'access',
    rpcs: ['ProjectService/GetIamPolicy', 'WorkspaceService/GetIamPolicy', 'RoleService/ListRoles', '?GroupService/GetGroup', '?AccessGrantService/ListAccessGrants'],
    description:
      'Who can query, export or change a database (or a whole project): every member and group from the project and ' +
      'workspace IAM policies, the roles that give it, conditions (scope, expiry) on those bindings, group members, ' +
      'and active just-in-time access grants.',
    input: {
      database: z.string().optional().describe('Database reference; or give project.'),
      project: z.string().optional().describe('Project id or title (all its databases).'),
      expandGroups: z.boolean().optional().describe('List group members (default true).'),
    },
    handler: async (a: { database?: string; project?: string; expandGroups?: boolean }, ctx) => {
      let projectName: string;
      let db: { instance: string; database: string; name: string } | undefined;
      if (a.database) {
        const d = await ctx.catalog.resolveDatabase(a.database);
        if (!d.project) return fail(`The project of ${d.name} is unknown.`);
        projectName = d.project;
        const [, instance, , database] = d.name.split('/');
        db = { instance: instance!, database: database!, name: d.name };
      } else if (a.project) {
        projectName = (await ctx.catalog.resolveProject(a.project)).name;
      } else return fail('Give database or project.');

      const workspace = await ctx.info.getWorkspace();
      const [proj, ws, perms] = await Promise.all([
        ctx.client.rpc<Policy>('ProjectService/GetIamPolicy', { resource: projectName }),
        workspace ? ctx.client.rpc<Policy>('WorkspaceService/GetIamPolicy', { resource: workspace }).catch(() => ({}) as Policy) : Promise.resolve({} as Policy),
        rolePermissions(ctx),
      ]);
      const has = (role: string, want: string[]) => (perms.get(role) ?? []).some((p) => want.includes(p));
      const principals = new Map<string, { roles: Set<string>; via: Set<string>; conditions: Set<string>; query: boolean; export: boolean; change: boolean }>();
      const add = (member: string, b: Binding, level: string, via?: string) => {
        const e = principals.get(member) ?? { roles: new Set(), via: new Set(), conditions: new Set(), query: false, export: false, change: false };
        e.roles.add(`${b.role} (${level})`);
        if (via) e.via.add(via);
        if (b.condition?.expression) e.conditions.add(b.condition.expression);
        e.query ||= has(b.role!, QUERY_PERMS);
        e.export ||= has(b.role!, EXPORT_PERMS);
        e.change ||= has(b.role!, CHANGE_PERMS);
        principals.set(member, e);
      };
      const groups = new Map<string, string[]>();
      for (const [policy, level] of [[proj, 'project'], [ws, 'workspace']] as const) {
        for (const b of policy.bindings ?? []) {
          if (!b.role) continue;
          if (db && conditionExcludes(b.condition?.expression, db.instance, db.database)) continue;
          for (const m of b.members ?? []) {
            add(m, b, level);
            if (m.startsWith('group:') && a.expandGroups !== false) {
              if (!groups.has(m)) groups.set(m, await groupMembers(ctx, m));
              for (const gm of groups.get(m)!) add(gm, b, level, m);
            }
          }
        }
      }
      const grants = await ctx.client
        .rpc<{ accessGrants?: { name: string; creator?: string; status?: string; targets?: string[]; expireTime?: string; unmask?: boolean; export?: boolean }[] }>(
          'AccessGrantService/ListAccessGrants',
          { parent: projectName, filter: 'status == "ACTIVE"', pageSize: 100 },
        )
        .catch(() => ({ accessGrants: [] }));
      const activeGrants = (grants.accessGrants ?? []).filter((g) => !db || (g.targets ?? []).some((t) => t.endsWith(db!.name)));
      return ok({
        scope: db?.name ?? projectName,
        principals: [...principals].map(([member, e]) => ({
          member,
          canQuery: e.query,
          canExport: e.export,
          canChange: e.change,
          roles: [...e.roles],
          ...(e.via.size ? { viaGroups: [...e.via] } : {}),
          ...(e.conditions.size ? { conditions: [...e.conditions] } : {}),
        })),
        justInTimeGrants: activeGrants.map((g) => ({ grant: g.name, user: g.creator, targets: g.targets, expires: g.expireTime, unmask: g.unmask, export: g.export })),
        note: 'Data masking still applies to querying unless a masking exemption covers the member.',
      });
    },
  });

  const listGrants = defineTool({
    name: 'bytebase_list_access_grants',
    title: 'Bytebase: list just-in-time access grants',
    toolset: 'access',
    rpcs: ['AccessGrantService/ListAccessGrants|AccessGrantService/SearchMyAccessGrants'],
    description: 'Just-in-time access grants in a project (requests, active, revoked). mine=true lists only yours.',
    input: {
      project: z.string().describe('Project id or title.'),
      status: z.enum(['PENDING', 'ACTIVE', 'REVOKED']).optional(),
      mine: z.boolean().optional(),
    },
    handler: async (a: { project: string; status?: string; mine?: boolean }, ctx) => {
      const p = await ctx.catalog.resolveProject(a.project);
      const method = a.mine ? 'AccessGrantService/SearchMyAccessGrants' : 'AccessGrantService/ListAccessGrants';
      const res = await ctx.client.rpc<{ accessGrants?: Record<string, unknown>[] }>(method, {
        parent: p.name,
        pageSize: 100,
        ...(a.status ? { filter: `status == "${a.status}"` } : {}),
        orderBy: 'create_time desc',
      });
      return ok({ project: p.name, accessGrants: res.accessGrants ?? [] });
    },
  });

  const requestAccess = defineTool({
    name: 'bytebase_request_access',
    title: 'Bytebase: request just-in-time query access',
    toolset: 'access',
    rpcs: ['AccessGrantService/CreateAccessGrant'],
    confirm: 'custom',
    coveredByInstance: 'request_access_grant',
    description:
      'Ask for time-boxed access to run one read-only query on a database (Bytebase Enterprise; the project must allow ' +
      'just-in-time access). Opens an ACCESS_GRANT issue that a human approves; the grant starts counting at approval.',
    input: {
      database: z.string().describe('Database reference.'),
      statement: z.string().min(1).describe('The read-only query you need to run.'),
      reason: z.string().min(1).max(1000).describe('Why you need it (shown to approvers).'),
      durationHours: z.number().int().min(1).max(24 * 30).describe('How long the access lasts once approved.'),
      unmask: z.boolean().optional().describe('Also see masked columns unmasked.'),
      export: z.boolean().optional().describe('Also allow exporting the result.'),
    },
    handler: async (a: { database: string; statement: string; reason: string; durationHours: number; unmask?: boolean; export?: boolean }, ctx) => {
      const guard = assertReadOnly(a.statement);
      if (!guard.ok) return fail(`Access grants are for read-only queries: ${guard.reason}`);
      const db = await ctx.catalog.resolveDatabase(a.database);
      if (!db.project) return fail(`The project of ${db.name} is unknown.`);
      const reason = oneLine(a.reason);
      const go = await ctx.confirm(
        [`REQUEST access to ${db.name} for ${a.durationHours} hour(s) after approval`, `query: ${JSON.stringify(a.statement)}`, `unmask: ${Boolean(a.unmask)}; export: ${Boolean(a.export)}`, `reason (sent as is): ${JSON.stringify(reason)}`].join('\n'),
        { db: db.name, reason },
      );
      if (!go.ok) return { content: [{ type: 'text', text: go.text }], isError: !go.text.startsWith('PREVIEW') };
      const res = await ctx.client.rpc<{ name?: string; issue?: string; status?: string }>('AccessGrantService/CreateAccessGrant', {
        parent: db.project,
        accessGrant: {
          targets: [db.name],
          query: a.statement,
          reason,
          ttl: `${a.durationHours * 3600}s`,
          ...(a.unmask ? { unmask: true } : {}),
          ...(a.export ? { export: true } : {}),
        },
      });
      return ok({ grant: res.name, status: res.status, issue: res.issue, ...(res.issue ? { url: issueUrl(cfg.baseUrl, res.issue) } : {}), note: 'Waits for approval in Bytebase.' });
    },
  });

  const revokeGrant = defineTool({
    name: 'bytebase_revoke_access_grant',
    title: 'Bytebase: revoke an access grant',
    toolset: 'access',
    rpcs: ['AccessGrantService/RevokeAccessGrant'],
    description: 'Revoke a just-in-time access grant (projects/<p>/accessGrants/<id>). Previewed first.',
    input: { grant: z.string().regex(/^projects\/[^/]+\/accessGrants\/[^/]+$/).describe('Access grant resource name.') },
    handler: async ({ grant }: { grant: string }, ctx) => ok(await ctx.client.rpc('AccessGrantService/RevokeAccessGrant', { name: grant })),
  });

  const setJit = defineTool({
    name: 'bytebase_set_jit_access',
    title: 'Bytebase: turn just-in-time access on or off for a project',
    toolset: 'access',
    rpcs: ['ProjectService/GetProject', 'ProjectService/UpdateProject'],
    confirm: 'custom-form-only',
    coveredByInstance: 'set_just_in_time_access',
    description:
      'Allow or stop just-in-time access requests in a project. Changes only that setting. The user confirms in a form.',
    input: { project: z.string().describe('Project id or title.'), enabled: z.boolean() },
    handler: async (a: { project: string; enabled: boolean }, ctx) => {
      const p = await ctx.catalog.resolveProject(a.project);
      const cur = await ctx.client.rpc<{ name: string; allowJustInTimeAccess?: boolean }>('ProjectService/GetProject', { name: p.name });
      if (Boolean(cur.allowJustInTimeAccess) === a.enabled) return ok({ project: p.name, allowJustInTimeAccess: a.enabled, note: `Already ${a.enabled ? 'on' : 'off'}; nothing changed.` });
      const go = await ctx.confirm(`${a.enabled ? 'ALLOW' : 'STOP'} just-in-time access requests in ${p.name}.`, { project: p.name, enabled: a.enabled, was: cur.allowJustInTimeAccess ?? false });
      if (!go.ok) return fail(go.text);
      const res = await ctx.client.rpc<{ allowJustInTimeAccess?: boolean }>('ProjectService/UpdateProject', {
        project: { name: p.name, allowJustInTimeAccess: a.enabled },
        updateMask: 'allowJustInTimeAccess',
      });
      return ok({ project: p.name, allowJustInTimeAccess: res.allowJustInTimeAccess ?? a.enabled });
    },
  });

  const listExemptions = defineTool({
    name: 'bytebase_list_masking_exemptions',
    title: 'Bytebase: list masking exemptions',
    toolset: 'access',
    rpcs: ['OrgPolicyService/GetPolicy'],
    description: 'Who in a project sees masked data unmasked, on what, and until when (the masking exemption policy).',
    input: { project: z.string().describe('Project id or title.') },
    handler: async ({ project }: { project: string }, ctx) => {
      const p = await ctx.catalog.resolveProject(project);
      const { exemptions } = await readExemptions(ctx, p.name);
      return ok({ project: p.name, exemptions: exemptions.map((e) => ({ members: e.members, condition: e.condition?.expression ?? '', reason: e.condition?.description })) });
    },
  });

  const grantExemption = defineTool({
    name: 'bytebase_grant_masking_exemption',
    title: 'Bytebase: grant a masking exemption',
    toolset: 'access',
    rpcs: ['OrgPolicyService/GetPolicy', 'OrgPolicyService/UpdatePolicy', '?DatabaseService/GetDatabase'],
    confirm: 'custom-form-only',
    coveredByInstance: 'grant_masking_exemption',
    description:
      'Let one member see masked data unmasked — on a database, schema, table or columns, or every database of the ' +
      'project — optionally until a time (Bytebase Enterprise). The user confirms in a form.',
    input: {
      project: z.string().describe('Project id or title.'),
      member: z.string().regex(MEMBER_RE, 'user:<email>, group:<email>, serviceAccount:<email> or workloadIdentity:<email>'),
      database: z.string().optional().describe('Database reference (or allDatabases).'),
      allDatabases: z.boolean().optional(),
      schema: z.string().optional(),
      table: z.string().optional(),
      columns: z.array(z.string()).optional(),
      expireTime: z.string().datetime({ offset: true }).optional().describe('RFC 3339 time the exemption ends.'),
      reason: z.string().max(1000).optional(),
    },
    handler: async (a: { project: string; member: string; database?: string; allDatabases?: boolean; schema?: string; table?: string; columns?: string[]; expireTime?: string; reason?: string }, ctx) => {
      if (Boolean(a.database) === Boolean(a.allDatabases)) return fail('Give exactly one of database or allDatabases.');
      if ((a.schema || a.table) && !a.database) return fail('schema/table need database.');
      if (a.columns?.length && !a.table) return fail('columns need table.');
      const p = await ctx.catalog.resolveProject(a.project);
      let dbName: string | undefined;
      if (a.database) {
        const d = await ctx.catalog.resolveDatabase(a.database);
        if (d.project !== p.name) return fail(`${d.name} belongs to ${d.project}, not ${p.name}.`);
        dbName = d.name;
      }
      const expression = exemptionCondition({ expireTime: a.expireTime, database: dbName, schema: a.schema, table: a.table, columns: a.columns });
      const { name, exemptions } = await readExemptions(ctx, p.name);
      const scope = dbName ? JSON.stringify({ database: dbName, schema: a.schema, table: a.table, columns: a.columns }) : 'every database in the project';
      const reason = oneLine(a.reason); // recorded exactly as shown
      const go = await ctx.confirm(
        [`GRANT masking exemption in ${p.name}`, `member: ${JSON.stringify(a.member)}`, `scope: ${scope}`, `until: ${a.expireTime ?? 'no expiry'}`, `condition: ${expression ? JSON.stringify(expression) : '(none — all data)'}`, reason ? `reason (recorded as is): ${JSON.stringify(reason)}` : ''].filter(Boolean).join('\n'),
        { name, expression, member: a.member, reason, policy: fingerprint(exemptions) },
      );
      if (!go.ok) return fail(go.text);
      const fresh = await rereadUnchanged(ctx, p.name, exemptions);
      if (!fresh) return fail('The masking exemption policy changed after the preview; nothing was written. Look again and retry.');
      fresh.push({ members: [a.member], condition: { expression, ...(reason ? { description: reason } : {}) } });
      await writeExemptions(ctx, name, fresh);
      return ok({ project: p.name, member: a.member, condition: expression, note: 'Revoke with bytebase_revoke_masking_exemption using this exact condition.' });
    },
  });

  const revokeExemption = defineTool({
    name: 'bytebase_revoke_masking_exemption',
    title: 'Bytebase: revoke a masking exemption',
    toolset: 'access',
    rpcs: ['OrgPolicyService/GetPolicy', 'OrgPolicyService/UpdatePolicy'],
    confirm: 'custom-form-only',
    coveredByInstance: 'revoke_masking_exemption',
    description: 'Remove a member from the masking exemption with this exact condition (from bytebase_list_masking_exemptions; "" = no condition). The user confirms in a form.',
    input: { project: z.string(), member: z.string().regex(MEMBER_RE), condition: z.string().describe('The exemption\'s exact condition expression.') },
    handler: async (a: { project: string; member: string; condition: string }, ctx) => {
      const p = await ctx.catalog.resolveProject(a.project);
      const { name, exemptions } = await readExemptions(ctx, p.name);
      let hit = false;
      const next = exemptions
        .map((e) => {
          if ((e.condition?.expression ?? '') !== a.condition || !(e.members ?? []).includes(a.member)) return e;
          hit = true;
          return { ...e, members: (e.members ?? []).filter((m) => m !== a.member) };
        })
        .filter((e) => (e.members ?? []).length > 0);
      if (!hit) {
        const held = exemptions.filter((e) => (e.members ?? []).includes(a.member)).map((e) => e.condition?.expression ?? '');
        return fail(`${a.member} has no exemption with that condition.${held.length ? ` Their conditions: ${JSON.stringify(held)}` : ''}`);
      }
      const go = await ctx.confirm(
        `REVOKE masking exemption in ${p.name}\nmember: ${JSON.stringify(a.member)}\ncondition: ${a.condition ? JSON.stringify(a.condition) : '(none — all data)'}`,
        { name, member: a.member, condition: a.condition, policy: fingerprint(exemptions) },
      );
      if (!go.ok) return fail(go.text);
      if (!(await rereadUnchanged(ctx, p.name, exemptions))) return fail('The masking exemption policy changed after the preview; nothing was written. Look again and retry.');
      await writeExemptions(ctx, name, next);
      return ok({ project: p.name, member: a.member, revoked: a.condition });
    },
  });

  return [whoCanAccess, listGrants, requestAccess, revokeGrant, setJit, listExemptions, grantExemption, revokeExemption];
}
