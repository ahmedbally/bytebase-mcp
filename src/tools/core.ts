/**
 * Core read tools: identity, catalog, schema, SQL (read-only by default), query history.
 * Ported from 0.2/0.3 with names and arguments unchanged.
 */

import { z } from 'zod';

import { describeApiCredential } from '../auth/apitoken.js';
import { makeTokenSource } from '../auth/token.js';
import { assertReadOnly } from '../core/sql.js';
import { flattenResult, type QueryResultRaw } from '../core/values.js';
import { defineTool, fail, ok, type ServerConfig, type TextResult, type ToolDef } from './types.js';


export function coreTools(cfg: ServerConfig): ToolDef[] {
  const tokenSource = makeTokenSource();

  const whoamiTool = defineTool({
    name: 'bytebase_whoami',
    toolset: 'core',
    rpcs: ['ActuatorService/GetActuatorInfo', 'UserService/GetCurrentUser', 'ProjectService/SearchProjects'],
    always: true,
    title: 'Bytebase: identity & connectivity check',
      description:
        'Verify the configured Bytebase token: returns the server version, the identity it maps to, and how long the token remains valid. Run this first when anything returns 401/403.',
      input: {},
    handler: async (args, ctx) => {
      const { client, catalog, schemas } = ctx;
      void client; void catalog; void schemas;
      const run = async () => {
      const [info, user] = await Promise.all([
        client.actuatorInfo().catch(() => ({}) as { version?: string }),
        client.currentUser(),
      ]);
      const projects = await catalog.listProjects();
      const mins = await tokenSource.minutesLeft().catch(() => undefined);
      const ceiling = await ctx.info.getCeiling().catch(() => 'NONE');
      return ok({
        bytebaseUrl: cfg.baseUrl,
        serverVersion: info.version ?? 'unknown',
        identity: user.email ?? user.name ?? 'unknown',
        readOnlyMode: !cfg.allowWriteSql,
        auth: tokenSource.describe(),
        apiCredential: describeApiCredential(),
        tokenValidFor: mins === undefined ? 'unknown' : `${mins} min`,
        mcpCeiling: ceiling === 'NONE' ? 'none (this version has no workspace MCP setting)' : ceiling,
        gates: {
          writeSql: cfg.allowWriteSql,
          changes: cfg.allowChanges,
          admin: cfg.allowAdmin,
        },
        visibleProjects: projects.map((p) => `${p.title} (${p.id})`),
      });
    };
      return (run as (a: unknown) => Promise<TextResult>)(args);
    },
  });

  const listProjectsTool = defineTool({
    name: 'bytebase_list_projects',
    toolset: 'core',
    rpcs: ['ProjectService/SearchProjects'],
    title: 'Bytebase: list projects',
      description: 'List every Bytebase project the configured identity can see.',
      input: {
        refresh: z.boolean().optional().describe('Bypass the 5-minute cache.'),
      },
    handler: async (args, ctx) => {
      const { client, catalog, schemas } = ctx;
      void client; void catalog; void schemas;
      const run = async ({ refresh }: { refresh?: boolean }) => {
      const projects = await catalog.listProjects(refresh ?? false);
      return ok({ count: projects.length, projects });
    };
      return (run as (a: unknown) => Promise<TextResult>)(args);
    },
  });

  const listDatabasesTool = defineTool({
    name: 'bytebase_list_databases',
    toolset: 'core',
    rpcs: ['DatabaseService/ListDatabases', 'ProjectService/SearchProjects'],
    title: 'Bytebase: list databases',
      description:
        'List databases with their instance, engine and environment. Use this to discover the reference string to pass to bytebase_query (format: <environment>/<instance>/<database>).',
      input: {
        project: z.string().optional().describe('Project id or title, e.g. "Salla-prod".'),
        environment: z.string().optional().describe('Filter by environment, e.g. "prod".'),
        search: z.string().optional().describe('Case-insensitive substring on the database name.'),
        refresh: z.boolean().optional(),
      },
    handler: async (args, ctx) => {
      const { client, catalog, schemas } = ctx;
      void client; void catalog; void schemas;
      const run = async ({
        project,
        environment,
        search,
        refresh,
      }: {
        project?: string;
        environment?: string;
        search?: string;
        refresh?: boolean;
      }) => {
        let dbs = await catalog.listDatabases(refresh ?? false);
        if (project) {
          const p = await catalog.resolveProject(project);
          dbs = dbs.filter((d) => d.project === p.name);
        }
        if (environment) {
          dbs = dbs.filter((d) => d.environment.toLowerCase() === environment.toLowerCase());
        }
        if (search) {
          dbs = dbs.filter((d) => d.databaseName.toLowerCase().includes(search.toLowerCase()));
        }
        return ok({
          count: dbs.length,
          databases: dbs.map((d) => ({
            ref: `${d.environment}/${d.instanceTitle}/${d.databaseName}`,
            resourceName: d.name,
            project: d.projectTitle,
            engine: `${d.engine}${d.engineVersion ? ' ' + d.engineVersion : ''}`,
            hasReadOnlyReplica: Boolean(d.readOnlyDataSourceId),
          })),
        });
      };
      return (run as (a: unknown) => Promise<TextResult>)(args);
    },
  });

  const searchTablesTool = defineTool({
    name: 'bytebase_search_tables',
    toolset: 'core',
    rpcs: ['DatabaseService/ListDatabases', 'DatabaseService/GetDatabaseMetadata'],
    title: 'Bytebase: search tables',
      description:
        'Find tables in a database by name or column name. Prefer this over dumping a schema — a production database here can hold ~1000 tables. Returns names and row counts only; use bytebase_describe_table for columns.',
      input: {
        database: z.string().describe('Database reference, e.g. "prod/aurora-prod/salla" or "salla".'),
        pattern: z.string().optional().describe('Substring to match on table name, then column names.'),
        limit: z.number().int().min(1).max(200).optional().describe('Max tables to return (default 50).'),
      },
    handler: async (args, ctx) => {
      const { client, catalog, schemas } = ctx;
      void client; void catalog; void schemas;
      const run = async ({ database, pattern, limit }: { database: string; pattern?: string; limit?: number }) => {
        const db = await catalog.resolveDatabase(database);
        const res = await schemas.searchTables(db.name, pattern, limit ?? 50);
        return ok({
          database: `${db.environment}/${db.instanceTitle}/${db.databaseName}`,
          tablesInDatabase: res.total,
          matched: res.matched,
          returned: res.tables.length,
          tables: res.tables.map((t) => ({
            name: t.name,
            rowCount: t.rowCount,
            columns: t.columns.length,
            comment: t.comment,
          })),
        });
      };
      return (run as (a: unknown) => Promise<TextResult>)(args);
    },
  });

  const describeTableTool = defineTool({
    name: 'bytebase_describe_table',
    toolset: 'core',
    rpcs: ['DatabaseService/ListDatabases', 'DatabaseService/GetDatabaseMetadata'],
    title: 'Bytebase: describe table',
      description:
        'Full definition of one table: columns with types and nullability, indexes, and foreign keys.',
      input: {
        database: z.string().describe('Database reference, e.g. "prod/aurora-prod/salla".'),
        table: z.string().describe('Exact table name.'),
      },
    handler: async (args, ctx) => {
      const { client, catalog, schemas } = ctx;
      void client; void catalog; void schemas;
      const run = async ({ database, table }: { database: string; table: string }) => {
      const db = await catalog.resolveDatabase(database);
      const t = await schemas.describeTable(db.name, table);
      return ok({
        database: `${db.environment}/${db.instanceTitle}/${db.databaseName}`,
        table: t.name,
        engine: t.engine,
        rowCount: t.rowCount,
        comment: t.comment,
        columns: t.columns,
        indexes: t.indexes,
        foreignKeys: t.foreignKeys,
      });
    };
      return (run as (a: unknown) => Promise<TextResult>)(args);
    },
  });

  const queryTool = defineTool({
    name: 'bytebase_query',
    toolset: 'core',
    rpcs: ['DatabaseService/ListDatabases', 'SQLService/Query'],
    title: 'Bytebase: run SQL query',
      description:
        `Execute SQL through the Bytebase SQL Editor and return rows as JSON. ${
          cfg.allowWriteSql
            ? 'WRITES ARE ENABLED on this server instance.'
            : 'Read-only: only SELECT/WITH/SHOW/DESCRIBE/EXPLAIN are accepted.'
        } Queries run under the configured Bytebase identity and are subject to its access policies, data masking and audit log.`,
      input: {
        database: z.string().describe('Database reference, e.g. "prod/aurora-prod/salla".'),
        statement: z.string().describe('A single SQL statement.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(cfg.maxLimit)
          .optional()
          .describe(`Max rows (default ${cfg.defaultLimit}).`),
        dataSource: z
          .enum(['readonly', 'admin'])
          .optional()
          .describe('Which data source to use. Defaults to the read-only replica when the instance has one.'),
      },
    handler: async (args, ctx) => {
      const { client, catalog, schemas } = ctx;
      void client; void catalog; void schemas;
      const run = async ({
        database,
        statement,
        limit,
        dataSource,
      }: {
        database: string;
        statement: string;
        limit?: number;
        dataSource?: 'readonly' | 'admin';
      }) => {
        if (!cfg.allowWriteSql) {
          const guard = assertReadOnly(statement);
          if (!guard.ok) return fail(new Error(`Blocked by read-only guard. ${guard.reason}`));
        }

        const db = await catalog.resolveDatabase(database);
        const rowLimit = limit ?? cfg.defaultLimit;

        const body: Record<string, unknown> = {
          name: db.name,
          statement,
          limit: rowLimit,
        };
        // Route reads to the replica when one exists, unless explicitly overridden.
        if (dataSource !== 'admin' && db.readOnlyDataSourceId) {
          body.dataSourceId = db.readOnlyDataSourceId;
        }

        const res = await client.rpc<{ results?: QueryResultRaw[] }>('SQLService/Query', body);
        const results = res.results ?? [];
        if (results.length === 0) return ok({ rows: [], rowCount: 0, note: 'No result set returned.' });

        const flat = results.map((r) => flattenResult(r, rowLimit));
        const first = flat[0]!;

        if (first.error) {
          return fail(new Error(`SQL error: ${first.error}`));
        }

        return ok({
          database: `${db.environment}/${db.instanceTitle}/${db.databaseName}`,
          executedStatement: first.executedStatement,
          latency: first.latency,
          rowCount: first.rowCount,
          truncated: first.truncated
            ? `Result hit the ${rowLimit}-row limit; there may be more rows.`
            : false,
          ...(first.maskedColumns.length
            ? { maskedColumns: first.maskedColumns, maskingNote: 'These columns are redacted by Bytebase masking policy — the values shown are not the real data.' }
            : {}),
          columns: first.columns,
          columnTypes: first.columnTypes,
          rows: first.rows,
          ...(flat.length > 1 ? { additionalResultSets: flat.slice(1) } : {}),
        });
      };
      return (run as (a: unknown) => Promise<TextResult>)(args);
    },
  });

  const queryHistoryTool = defineTool({
    name: 'bytebase_query_history',
    toolset: 'core',
    rpcs: ['SQLService/SearchQueryHistories'],
    title: 'Bytebase: recent query history',
      description:
        'Recent SQL Editor queries recorded by Bytebase. Useful for recovering a query you ran earlier or seeing how a table is normally joined.',
      input: {
        limit: z.number().int().min(1).max(100).optional().describe('Default 20.'),
        database: z.string().optional().describe('Filter to one database reference.'),
      },
    handler: async (args, ctx) => {
      const { client, catalog, schemas } = ctx;
      void client; void catalog; void schemas;
      const run = async ({ limit, database }: { limit?: number; database?: string }) => {
      const pageSize = limit ?? 20;
      const res = await client.rpc<{ queryHistories?: any[] }>('SQLService/SearchQueryHistories', {
        pageSize,
      });
      let items = res.queryHistories ?? [];
      if (database) {
        const db = await catalog.resolveDatabase(database);
        items = items.filter((h) => h.database === db.name);
      }
      return ok({
        count: items.length,
        history: items.map((h) => ({
          database: h.database,
          creator: h.creator,
          at: h.createTime,
          duration: h.duration,
          type: h.type,
          error: h.error,
          statement: h.statement,
        })),
      });
    };
      return (run as (a: unknown) => Promise<TextResult>)(args);
    },
  });

  return [whoamiTool, listProjectsTool, listDatabasesTool, searchTablesTool, describeTableTool, queryTool, queryHistoryTool];
}
