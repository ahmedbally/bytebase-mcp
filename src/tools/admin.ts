/**
 * Workspace administration and audit. Bytebase classifies these EXCLUDED: it
 * does not serve them to agents at all. They are here for operators who opt
 * in explicitly — BYTEBASE_TOOLSETS=+admin,+audit and BYTEBASE_ALLOW_ADMIN
 * (plus BYTEBASE_ALLOW_CHANGES to modify) — and still run under the caller's
 * own Bytebase permissions. Custom roles and the full audit log are
 * Enterprise features; other plans answer PermissionDenied.
 */

import { z } from 'zod';

import { defineTool, fail, ok, type ServerConfig, type ToolDef } from './types.js';

const q = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

export function adminTools(_cfg: ServerConfig): ToolDef[] {
  const listRoles = defineTool({
    name: 'bytebase_list_roles',
    title: 'Bytebase: list roles and their permissions',
    toolset: 'admin',
    rpcs: ['RoleService/ListRoles'],
    description: 'Built-in and custom roles with their permissions (optionally only roles holding a permission).',
    input: { permission: z.string().optional().describe('Only roles with this permission, e.g. "bb.sql.select".') },
    handler: async ({ permission }: { permission?: string }, ctx) => {
      const res = await ctx.client.rpc<{ roles?: { name: string; title?: string; type?: string; permissions?: string[] }[] }>('RoleService/ListRoles', {});
      const roles = (res.roles ?? []).filter((r) => !permission || (r.permissions ?? []).includes(permission));
      return ok({ roles: roles.map((r) => ({ role: r.name, title: r.title, type: r.type, permissions: permission ? undefined : r.permissions?.length, ...(permission ? {} : { sample: r.permissions?.slice(0, 15) }) })) });
    },
  });

  const upsertRole = defineTool({
    name: 'bytebase_save_custom_role',
    title: 'Bytebase: create or update a custom role',
    toolset: 'admin',
    rpcs: ['RoleService/GetRole', 'RoleService/CreateRole', 'RoleService/UpdateRole'],
    description:
      'Create a custom role, or replace the permissions/title of an existing custom role (Bytebase Enterprise). ' +
      'Previewed first; needs BYTEBASE_ALLOW_ADMIN and BYTEBASE_ALLOW_CHANGES.',
    input: {
      roleId: z.string().regex(/^[a-z][a-z0-9-]{2,62}$/).describe('Role id (4-63 chars, lowercase, digits, hyphens).'),
      title: z.string().min(1).max(200),
      description: z.string().max(1000).optional(),
      permissions: z.array(z.string().regex(/^bb\.[a-zA-Z.]+$/)).min(1).describe('Permissions, e.g. ["bb.sql.select","bb.databases.get"].'),
    },
    handler: async (a: { roleId: string; title: string; description?: string; permissions: string[] }, ctx) => {
      const name = `roles/${a.roleId}`;
      const existing = await ctx.client.rpc<{ name: string; type?: string }>('RoleService/GetRole', { name }).catch(() => undefined);
      if (existing?.type === 'BUILT_IN') return fail(`${name} is a built-in role and cannot be changed.`);
      const role = { name, title: a.title, description: a.description ?? '', permissions: a.permissions };
      const res = existing
        ? await ctx.client.rpc('RoleService/UpdateRole', { role, updateMask: 'title,description,permissions' })
        : await ctx.client.rpc('RoleService/CreateRole', { role, roleId: a.roleId });
      return ok({ [existing ? 'updated' : 'created']: res });
    },
  });

  const listUsers = defineTool({
    name: 'bytebase_list_users',
    title: 'Bytebase: list workspace users',
    toolset: 'admin',
    rpcs: ['UserService/ListUsers'],
    description: 'Workspace users (email, name, type, state), optionally filtered by a substring of name or email.',
    input: { search: z.string().optional(), limit: z.number().int().min(1).max(1000).optional() },
    handler: async ({ search, limit }: { search?: string; limit?: number }, ctx) => {
      const res = await ctx.client.rpc<{ users?: { name: string; email?: string; title?: string; userType?: string; state?: string }[] }>('UserService/ListUsers', {
        pageSize: limit ?? 200,
        ...(search ? { filter: `name.matches(${q(search)}) || email.matches(${q(search)})` } : {}),
      });
      return ok({ users: (res.users ?? []).map((u) => ({ user: u.name, email: u.email, name: u.title, type: u.userType, state: u.state })) });
    },
  });

  const auditSearch = defineTool({
    name: 'bytebase_search_audit_logs',
    title: 'Bytebase: search the audit log',
    toolset: 'audit',
    rpcs: ['AuditLogService/SearchAuditLogs'],
    description:
      'Who did what, when: audit entries filtered by actor, API method, resource, severity, time range, or MCP ' +
      'activity (newest first). Full audit log is Bytebase Enterprise.',
    input: {
      project: z.string().optional().describe('Project id or title (default: whole workspace).'),
      actor: z.string().optional().describe('users/<email>, serviceAccounts/<email> or a bare email.'),
      method: z.string().optional().describe('API method, e.g. "SQLService/Query" or "/bytebase.v1.SQLService/Query".'),
      resource: z.string().optional(),
      severity: z.enum(['INFO', 'WARNING', 'ERROR', 'CRITICAL']).optional(),
      since: z.string().datetime({ offset: true }).optional(),
      until: z.string().datetime({ offset: true }).optional(),
      mcpOnly: z.boolean().optional().describe('Only entries produced by MCP agents.'),
      limit: z.number().int().min(1).max(100).optional(),
    },
    handler: async (
      a: { project?: string; actor?: string; method?: string; resource?: string; severity?: string; since?: string; until?: string; mcpOnly?: boolean; limit?: number },
      ctx,
    ) => {
      const parts: string[] = [];
      if (a.actor) parts.push(`actor == ${q(a.actor.includes('/') ? a.actor : `users/${a.actor}`)}`);
      if (a.method) parts.push(`method == ${q(a.method.startsWith('/') ? a.method : `/bytebase.v1.${a.method}`)}`);
      if (a.resource) parts.push(`resource == ${q(a.resource)}`);
      if (a.severity) parts.push(`severity == ${q(a.severity)}`);
      if (a.since) parts.push(`create_time >= ${q(new Date(a.since).toISOString())}`);
      if (a.until) parts.push(`create_time <= ${q(new Date(a.until).toISOString())}`);
      if (a.mcpOnly) parts.push('mcp == true');
      const parent = a.project ? (await ctx.catalog.resolveProject(a.project)).name : await ctx.info.getWorkspace();
      const res = await ctx.client.rpc<{ auditLogs?: Record<string, any>[] }>('AuditLogService/SearchAuditLogs', {
        ...(parent ? { parent } : {}),
        filter: parts.join(' && '),
        orderBy: 'create_time desc',
        pageSize: a.limit ?? 50,
      });
      return ok({
        filter: parts.join(' && ') || '(none)',
        entries: (res.auditLogs ?? []).map((l) => ({
          time: l.createTime,
          actor: l.actor,
          method: l.method,
          resource: l.resource,
          severity: l.severity,
          status: l.status?.code ? `${l.status.code}: ${l.status.message ?? ''}` : 'OK',
          request: typeof l.request === 'string' ? l.request.slice(0, 300) : undefined,
          ...(l.mcpDelegation ? { mcp: l.mcpDelegation } : {}),
        })),
      });
    },
  });

  return [listRoles, upsertRole, listUsers, auditSearch];
}
