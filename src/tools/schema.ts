/**
 * Schema questions answered from what Bytebase already records:
 *   - drift: has the live schema moved away from what the last Bytebase
 *     change left (someone changed it outside Bytebase)?
 *   - compare: how do two databases differ (e.g. staging vs prod)?
 *   - impact: before running a statement, what does it touch — table sizes,
 *     indexes, foreign keys pointing at it, views/functions/triggers that use
 *     it, recent changes and open issues on the same database?
 * All reads. Diffs are computed locally (diff.ts) from schema dumps.
 */

import { z } from 'zod';

import { diffLines } from '../core/diff.js';
import { decide } from '../core/policy.js';
import { issueUrl } from '../core/issues.js';
import type { TableMeta } from '../core/schema.js';
import { defineTool, fail, ok, type ServerConfig, type ToolContext, type ToolDef } from './types.js';

const CHANGELOGS = 'ChangelogService/ListChangelogs|DatabaseService/ListChangelogs';

interface Changelog {
  name: string;
  createTime?: string;
  status?: string;
  schema?: string;
  taskRun?: string;
  planTitle?: string;
}

async function dump(ctx: ToolContext, dbName: string): Promise<string> {
  const res = await ctx.client.rpc<{ schema?: string }>('DatabaseService/GetDatabaseSchema', { name: `${dbName}/schema` });
  return res.schema ?? '';
}

async function changelogs(ctx: ToolContext, dbName: string, full: boolean, pageSize = 10): Promise<Changelog[]> {
  const res = await ctx.client.call<{ changelogs?: Changelog[] }>(CHANGELOGS, {
    parent: dbName,
    pageSize,
    ...(full ? { view: 'CHANGELOG_VIEW_FULL' } : {}),
  });
  return (res.changelogs ?? []).sort((a, b) => String(b.createTime ?? '').localeCompare(String(a.createTime ?? '')));
}

const IDENT = String.raw`((?:[\`"\[]?[\w$]+[\`"\]]?\.)?[\`"\[]?[\w$]+[\`"\]]?)`;
const TABLE_PATTERNS: [RegExp, string][] = [
  [new RegExp(String.raw`\b(ALTER|DROP|TRUNCATE)\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${IDENT}`, 'gi'), '$1'],
  [new RegExp(String.raw`\bUPDATE\s+(?:ONLY\s+)?${IDENT}`, 'gi'), 'UPDATE'],
  [new RegExp(String.raw`\bDELETE\s+FROM\s+(?:ONLY\s+)?${IDENT}`, 'gi'), 'DELETE'],
  [new RegExp(String.raw`\bINSERT\s+(?:IGNORE\s+)?INTO\s+${IDENT}`, 'gi'), 'INSERT'],
  [new RegExp(String.raw`\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:[\w$\`"]+\s+)?ON\s+(?:ONLY\s+)?${IDENT}`, 'gi'), 'CREATE INDEX'],
  [new RegExp(String.raw`\bRENAME\s+TABLE\s+${IDENT}`, 'gi'), 'RENAME'],
];

/** Tables a statement writes to, with the operations, from a light scan of the SQL. */
export function tablesTouched(sql: string): { table: string; schema?: string; ops: string[] }[] {
  const clean = sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
  const found = new Map<string, Set<string>>();
  for (const [re, label] of TABLE_PATTERNS) {
    for (const m of clean.matchAll(re)) {
      const ident = (m[2] ?? m[1])!;
      const op = label.startsWith('$') ? m[1]!.toUpperCase() : label;
      const name = ident.replace(/[`"[\]]/g, '');
      if (/^(IF|ONLY|TABLE|SET|INTO)$/i.test(name)) continue;
      found.set(name, (found.get(name) ?? new Set()).add(op));
    }
  }
  return [...found].map(([full, ops]) => {
    const [a, b] = full.split('.');
    return b ? { schema: a, table: b, ops: [...ops] } : { table: a!, ops: [...ops] };
  });
}

/** Views, functions, triggers, rules and policies in a schema dump whose definition mentions a table. */
function dependents(schemaDump: string, table: string): string[] {
  const re = new RegExp(String.raw`(^|[^\w$])["\`\[]?${table.replace(/[$]/g, '\\$')}["\`\]]?([^\w$]|$)`, 'i');
  const definer = /^CREATE\s+(OR\s+REPLACE\s+)?((MATERIALIZED\s+)?VIEW|FUNCTION|PROCEDURE|TRIGGER|RULE|POLICY|EVENT)\b/i;
  return schemaDump
    .split(/;\s*\n/)
    .map((s) => s.trim())
    .filter((s) => definer.test(s) && re.test(s))
    .map((s) => s.split('\n')[0]!.slice(0, 160));
}

export function schemaTools(cfg: ServerConfig): ToolDef[] {
  const drift = defineTool({
    name: 'bytebase_schema_drift',
    title: 'Bytebase: detect schema drift',
    toolset: 'schema',
    rpcs: [CHANGELOGS, 'DatabaseService/GetDatabaseSchema', '?DatabaseService/SyncDatabase'],
    tier: 'read', // the optional sync only refreshes Bytebase's metadata copy
    mutating: false,
    description:
      'Has this database\'s live schema drifted from what the last Bytebase change left? Compares the current schema ' +
      'dump with the schema recorded by the latest successful changelog and shows the differences (changes made ' +
      'outside Bytebase). Bytebase refreshes the live schema on sync; sync first if it may be stale.',
    input: {
      database: z.string().describe('Database reference, e.g. "prod/aurora-prod/salla".'),
      sync: z.boolean().optional().describe('Re-read the live schema first (default true; only when changes are allowed, since Bytebase classes sync as a write). Otherwise the last sync is compared.'),
    },
    handler: async ({ database, sync }: { database: string; sync?: boolean }, ctx) => {
      const db = await ctx.catalog.resolveDatabase(database);
      // SyncDatabase only refreshes Bytebase's copy of the schema, but Bytebase
      // classifies it WRITE for agents, so it runs only when changes are allowed.
      let synced = false;
      const canSync = decide('write', true, await ctx.info.getCeiling(), ctx.cfg).ok;
      if (sync !== false && canSync) {
        synced = await ctx.client.rpc('DatabaseService/SyncDatabase', { name: db.name }).then(() => true, () => false);
      }
      const [current, logs] = await Promise.all([dump(ctx, db.name), changelogs(ctx, db.name, true)]);
      const baseline = logs.find((l) => l.status === 'DONE' && l.schema);
      if (!baseline) {
        return ok({ database: db.name, drift: 'unknown', note: 'No successful Bytebase change with a recorded schema yet, so there is no baseline.' });
      }
      const d = diffLines(baseline.schema!, current);
      return ok({
        database: db.name,
        drift: d.identical ? 'none' : 'detected',
        liveSchema: synced
          ? 'synced just now'
          : `as of Bytebase's last sync${canSync ? ' (sync failed)' : ' (syncing needs BYTEBASE_ALLOW_CHANGES; sync in the UI for a fresh check)'}`,
        baseline: { changelog: baseline.name, at: baseline.createTime, plan: baseline.planTitle },
        ...(d.identical ? {} : { added: d.added, removed: d.removed, diff: d.hunks.map((h) => [h.header, ...h.lines].join('\n')).join('\n'), truncated: d.truncated }),
      });
    },
  });

  const compare = defineTool({
    name: 'bytebase_schema_compare',
    title: 'Bytebase: compare two database schemas',
    toolset: 'schema',
    rpcs: ['DatabaseService/GetDatabaseSchema'],
    description:
      'Diff the schemas of two databases (e.g. "staging/main/shop" vs "prod/main/shop"): lines only in the source are ' +
      '"-", lines only in the target are "+". Use it to check an environment is in step before shipping a change.',
    input: {
      source: z.string().describe('Database reference to compare from (e.g. staging).'),
      target: z.string().describe('Database reference to compare to (e.g. prod).'),
    },
    handler: async ({ source, target }: { source: string; target: string }, ctx) => {
      const [a, b] = await Promise.all([ctx.catalog.resolveDatabase(source), ctx.catalog.resolveDatabase(target)]);
      const [sa, sb] = await Promise.all([dump(ctx, a.name), dump(ctx, b.name)]);
      const d = diffLines(sa, sb);
      return ok({
        source: a.name,
        target: b.name,
        identical: d.identical,
        ...(d.identical ? {} : { onlyInTarget: d.added, onlyInSource: d.removed, diff: d.hunks.map((h) => [h.header, ...h.lines].join('\n')).join('\n'), truncated: d.truncated }),
      });
    },
  });

  const impact = defineTool({
    name: 'bytebase_change_impact',
    title: 'Bytebase: what would this statement affect?',
    toolset: 'schema',
    rpcs: ['DatabaseService/GetDatabaseMetadata', 'DatabaseService/GetDatabaseSchema', '?' + CHANGELOGS, '?IssueService/SearchIssues'],
    description:
      'Before running or proposing a SQL change: the tables it writes to with their size (row estimate), indexes and ' +
      'columns, foreign keys from other tables that point at them, views/functions/triggers that use them, the last ' +
      'changes to the database, and other open issues on it. Bytebase\'s plan checks add the exact affected-row count ' +
      'when you propose the change.',
    input: {
      database: z.string().describe('Database reference.'),
      statement: z.string().min(1).describe('The SQL you intend to run.'),
    },
    handler: async ({ database, statement }: { database: string; statement: string }, ctx) => {
      const db = await ctx.catalog.resolveDatabase(database);
      const touched = tablesTouched(statement);
      if (!touched.length) return fail('Found no table this statement writes to (it may be read-only or use syntax this scan does not know).');
      const [meta, schemaDump, logs, issues] = await Promise.all([
        ctx.schemas.get(db.name),
        dump(ctx, db.name).catch(() => ''),
        changelogs(ctx, db.name, false, 5).catch(() => [] as Changelog[]),
        db.project
          ? ctx.client
              .rpc<{ issues?: { name: string; title?: string; status?: string; createTime?: string }[] }>('IssueService/SearchIssues', {
                parent: db.project,
                filter: 'status == "OPEN"',
                pageSize: 50,
              })
              .catch(() => ({ issues: [] }))
          : Promise.resolve({ issues: [] }),
      ]);
      const findTable = (t: { table: string; schema?: string }): TableMeta | undefined =>
        meta.tables.find((x) => x.name.toLowerCase() === t.table.toLowerCase() && (!t.schema || x.schema.toLowerCase() === t.schema.toLowerCase()));

      const tables = touched.map((t) => {
        const m = findTable(t);
        const referencedBy = meta.tables.flatMap((other) =>
          other.foreignKeys
            .filter((fk) => fk.referencedTable?.toLowerCase() === t.table.toLowerCase())
            .map((fk) => `${other.schema ? other.schema + '.' : ''}${other.name}(${(fk.columns ?? []).join(',')}) via ${fk.name}`),
        );
        return {
          table: m ? `${m.schema ? m.schema + '.' : ''}${m.name}` : t.table,
          operations: t.ops,
          exists: Boolean(m),
          ...(m
            ? {
                rowEstimate: m.rowCount,
                columns: m.columns.length,
                indexes: m.indexes.map((i) => `${i.name}${i.primary ? ' (PK)' : i.unique ? ' (unique)' : ''}: ${(i.expressions ?? []).join(', ')}`),
                foreignKeys: m.foreignKeys.map((fk) => `${fk.name}: (${(fk.columns ?? []).join(',')}) -> ${fk.referencedTable}`),
              }
            : {}),
          referencedBy,
          usedBy: schemaDump ? dependents(schemaDump, t.table).slice(0, 15) : undefined,
        };
      });
      const warnings: string[] = [];
      for (const t of tables) {
        if (!t.exists && !t.operations.includes('INSERT')) warnings.push(`${t.table} does not exist in ${db.databaseName}.`);
        if (t.operations.some((o) => o === 'DROP' || o === 'TRUNCATE')) warnings.push(`${t.operations.join('/')} on ${t.table} cannot be undone by Bytebase's prior backup.`);
        if ((t.operations.includes('UPDATE') || t.operations.includes('DELETE')) && !/\bWHERE\b/i.test(statement)) warnings.push(`${t.operations.join('/')} on ${t.table} has no WHERE clause: every row is affected.`);
        if (t.referencedBy.length && t.operations.some((o) => ['DROP', 'TRUNCATE', 'DELETE', 'ALTER'].includes(o))) warnings.push(`${t.table} is referenced by ${t.referencedBy.length} foreign key(s).`);
        if ((t.usedBy?.length ?? 0) > 0 && t.operations.some((o) => ['DROP', 'ALTER', 'RENAME'].includes(o))) warnings.push(`${t.table} is used by ${t.usedBy!.length} view/function/trigger definition(s).`);
        if ((t.rowEstimate ?? 0) > 1_000_000 && t.operations.some((o) => ['ALTER', 'CREATE INDEX'].includes(o))) warnings.push(`${t.table} has ~${t.rowEstimate} rows: schema changes may lock or take long; consider an online migration.`);
      }
      const dbIssues = (issues.issues ?? []).slice(0, 10);
      return ok({
        database: db.name,
        tables,
        warnings,
        recentChanges: logs.map((l) => ({ changelog: l.name, at: l.createTime, status: l.status, plan: l.planTitle })),
        openIssuesInProject: dbIssues.map((i) => ({ issue: i.name, title: i.title, url: issueUrl(cfg.baseUrl, i.name) })),
      });
    },
  });

  return [drift, compare, impact];
}
