// Pure helpers behind the schema and access tools (no network).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.BYTEBASE_MCP_HOME = mkdtempSync(join(tmpdir(), 'bbmcp-tools-'));
const { tablesTouched } = await import('../dist/tools/schema.js');
const { exemptionCondition } = await import('../dist/tools/access.js');
const { oneLine, untrusted } = await import('../dist/tools/review.js');
const { diffLines } = await import('../dist/core/diff.js');

let pass = 0;
const failures = [];
const t = (name, cond) => (cond ? pass++ : failures.push(name));
const names = (sql) => tablesTouched(sql).map((x) => `${x.schema ? x.schema + '.' : ''}${x.table}:${x.ops.join('+')}`).sort().join(' ');

t('update/delete/insert', names('UPDATE a SET x=1; DELETE FROM b WHERE 1; INSERT INTO c VALUES (1)') === 'a:UPDATE b:DELETE c:INSERT');
t('alter/drop schema-qualified, quoted', names('ALTER TABLE "public"."orders" ADD COLUMN n int; DROP TABLE IF EXISTS `s`.`t`') === 'public.orders:ALTER s.t:DROP');
t('create index on', names('CREATE UNIQUE INDEX CONCURRENTLY idx ON users (email)') === 'users:CREATE INDEX');
t('comments ignored', names('-- DELETE FROM x\nUPDATE y SET a=1 /* DROP TABLE z */') === 'y:UPDATE');
t('select touches nothing', tablesTouched('SELECT * FROM a').length === 0);

// Bytebase tool_exemption.go condition() format
t('exemption: db+table+columns+expiry', exemptionCondition({ expireTime: '2027-01-01T00:00:00Z', database: 'instances/prod/databases/hr', table: 't', columns: ['a', 'b'] }) ===
  'request.time < timestamp("2027-01-01T00:00:00.000Z") && (resource.instance_id == "prod" && resource.database_name == "hr" && resource.table_name == "t" && resource.column_name in ["a", "b"])');
t('exemption: one column, no expiry', exemptionCondition({ database: 'projects/p/instances/i/databases/d', schema: 's', table: 't', columns: ['c'] }) ===
  'resource.instance_id == "i" && resource.database_name == "d" && resource.schema_name == "s" && resource.table_name == "t" && resource.column_name == "c"');
t('exemption: all databases, no expiry', exemptionCondition({}) === '');
t('exemption: expiry only', exemptionCondition({ expireTime: '2027-01-01T00:00:00Z' }) === 'request.time < timestamp("2027-01-01T00:00:00.000Z")');

t('oneLine strips controls', oneLine('a\nb\u2028c\td') === 'a b c d');
t('untrusted quotes and caps', untrusted('x'.repeat(300), 10) === JSON.stringify('x'.repeat(10) + '…'));

t('diff identical', diffLines('a\nb', 'a\nb  ').identical);
const d = diffLines('a\nb\nc', 'a\nc\nd');
t('diff counts', d.added === 1 && d.removed === 1 && d.hunks.length === 1);

console.log(`tools: passed=${pass} failed=${failures.length}`);
for (const f of failures) console.log(`FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
