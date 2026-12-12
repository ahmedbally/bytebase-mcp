// Policy, compat and confirmation logic (no network).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.BYTEBASE_MCP_HOME = mkdtempSync(join(tmpdir(), 'bbmcp-policy-'));

const compat = await import('../dist/core/compat.js');
const policy = await import('../dist/core/policy.js');
const { confirmChange } = await import('../dist/core/confirm.js');

let pass = 0;
const failures = [];
const t = (name, cond) => (cond ? pass++ : failures.push(name));

// --- compat
t('compare versions', compat.compareVersions('3.22.1', '3.22.0') > 0 && compat.compareVersions('3.9.0', '3.10.0') < 0);
t('effective: newer than known -> latest', compat.effectiveVersion('9.0.0') === compat.latestKnownVersion());
t('effective: between releases -> older', compat.effectiveVersion('3.22.5') === '3.22.1' || compat.effectiveVersion('3.22.5').startsWith('3.22'));
t('effective: unknown -> latest', compat.effectiveVersion(undefined) === compat.latestKnownVersion());

const old = new compat.RpcAvailability();
old.version = '3.20.0';
const neu = new compat.RpcAvailability();
neu.version = '3.25.1';
const changelogs = ['ChangelogService/ListChangelogs', 'DatabaseService/ListChangelogs'];
t('changelogs: old server uses DatabaseService', old.pick(changelogs) === 'DatabaseService/ListChangelogs');
t('changelogs: new server uses ChangelogService', neu.pick(changelogs) === 'ChangelogService/ListChangelogs');
t('saved queries absent on 3.20', !old.has('SavedQueryService/SearchSavedQueries'));
t('firstVersionWith', old.firstVersionWith(['SavedQueryService/SearchSavedQueries']) === '3.22.0');
neu.markMissing('ChangelogService/ListChangelogs');
t('markMissing falls back', neu.pick(changelogs) === undefined || neu.pick(changelogs) === 'DatabaseService/ListChangelogs');

// --- tiers from Bytebase's classification
t('READ -> read', policy.tierOf(['SQLService/Query']) === 'read');
t('WRITE -> write', policy.tierOf(['PlanService/CreatePlan']) === 'write');
t('EXCLUDED -> admin', policy.tierOf(['WorkspaceService/SetIamPolicy']) === 'admin');
t('FORBIDDEN -> never', policy.tierOf(['ServiceAccountService/CreateServiceAccount']) === 'never');
t('unknown -> never', policy.tierOf(['NopeService/Nope']) === 'never');
t('optional prefix ignored', policy.tierOf(['?IssueService/GetIssue']) === 'read');
t('mutating verbs', policy.isMutatingMethod('IssueService/CreateIssue') && !policy.isMutatingMethod('IssueService/ListIssues'));

t('EXCLUDED Get is not a change', !policy.isMutatingMethod('UserService/GetUser'));
t('Export is a change', policy.isMutatingMethod('SQLService/Export'));
t('Test* is a change unless READ', policy.isMutatingMethod('SettingService/TestEmailSetting') || policy.tierOf(['SettingService/TestEmailSetting']) === 'never');
t('normalize op', policy.normalizeOperation('/bytebase.v1.SQLService/Query') === 'SQLService/Query');

// --- ceiling fails closed when unreadable
{
  const { ServerInfo } = await import('../dist/core/serverinfo.js');
  const fake = { rpc: async () => { throw new Error('down'); }, availability: {} };
  const unknown = new ServerInfo('http://127.0.0.1:1', fake);
  t('unreadable ceiling, unknown version -> READ_ONLY', (await unknown.getCeiling()) === 'READ_ONLY');
  const old = new ServerInfo('http://127.0.0.1:1', fake);
  old.setVersion('3.20.0');
  t('unreadable ceiling, 3.20 -> NONE', (await old.getCeiling()) === 'NONE');
}

// --- decisions
const off = { allowWriteSql: false, allowChanges: false, allowAdmin: false };
const on = { allowWriteSql: true, allowChanges: true, allowAdmin: true };
t('read always ok', policy.decide('read', false, 'READ_ONLY', off).ok);
t('disabled blocks read', !policy.decide('read', false, 'DISABLED', on).ok);
t('draft ok by default', policy.decide('draft', true, 'NONE', off).ok);
t('draft blocked by READ_ONLY ceiling', !policy.decide('draft', true, 'READ_ONLY', on).ok);
t('write needs opt-in', !policy.decide('write', true, 'READ_WRITE', off).ok);
t('write ok with opt-in', policy.decide('write', true, 'READ_WRITE', on).ok);
t('write blocked by READ_ONLY', !policy.decide('write', true, 'READ_ONLY', on).ok);
t('admin needs opt-in', !policy.decide('admin', false, 'NONE', { ...on, allowAdmin: false }).ok);
t('admin read ok with admin only', policy.decide('admin', false, 'NONE', { ...off, allowAdmin: true }).ok);
t('admin change also needs changes', !policy.decide('admin', true, 'NONE', { ...off, allowAdmin: true }).ok);

// --- instance tools follow the package default (security finding)
t('instance read tool', policy.instanceToolTier('get_schema') === 'read');
t('instance decide_issue is write', policy.instanceToolTier('decide_issue') === 'write');
t('instance unknown is write', policy.instanceToolTier('future_tool') === 'write');
t('call_api FORBIDDEN', policy.callApiTier('ServiceAccountService/CreateServiceAccount') === 'never');
t('call_api read', policy.callApiTier('/bytebase.v1.DatabaseService/ListDatabases') === 'read');

// --- instance call_api before 3.22 (no per-RPC gating on the instance)
t('3.20: approve via call_api refused', Boolean(policy.instanceCallApiRefusal('IssueService/ApproveIssue', '3.20.0')));
t('3.20: write via call_api refused', Boolean(policy.instanceCallApiRefusal('PlanService/CreatePlan', '3.20.0')));
t('3.20: read via call_api allowed', !policy.instanceCallApiRefusal('DatabaseService/ListDatabases', '3.20.0'));
t('unknown version fails closed', Boolean(policy.instanceCallApiRefusal('PlanService/CreatePlan', undefined)));
t('3.25: governed by Bytebase', !policy.instanceCallApiRefusal('IssueService/ApproveIssue', '3.25.1'));

// --- confirmations
const args = { project: 'p', x: 1 };
const first = await confirmChange({ tool: 'demo', args, summary: 'do it', mode: 'preview-or-form' });
t('preview first', !first.ok && first.text.startsWith('PREVIEW'));
const token = /confirm_token="([^"]+)"/.exec(first.text)?.[1];
const changed = await confirmChange({ tool: 'demo', args: { ...args, x: 2, confirm_token: token }, summary: 'do it', mode: 'preview-or-form' });
t('token bound to args', !changed.ok);
const again = await confirmChange({ tool: 'demo', args: { ...args, confirm_token: token }, summary: 'do it', mode: 'preview-or-form' });
t('token accepted for same args', again.ok);
const reuse = await confirmChange({ tool: 'demo', args: { ...args, confirm_token: token }, summary: 'do it', mode: 'preview-or-form' });
t('token single-use', !reuse.ok);
const formOnly = await confirmChange({ tool: 'decide', args, summary: 's', mode: 'form-only' });
t('form-only refuses without elicitation', !formOnly.ok && /form/.test(formOnly.text));
const declined = await confirmChange({ tool: 'd', args, summary: 's', mode: 'form-only', elicit: async () => ({ action: 'decline' }) });
t('declined form', !declined.ok);
const accepted = await confirmChange({ tool: 'd', args, summary: 's', mode: 'form-only', elicit: async () => ({ action: 'accept', content: { confirm: true } }) });
t('accepted form', accepted.ok);

console.log(`policy: passed=${pass} failed=${failures.length}`);
for (const f of failures) console.log(`FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
