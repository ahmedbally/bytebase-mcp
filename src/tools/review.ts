/**
 * Review actions: approve or reject an issue, comment, re-run plan checks.
 *
 * Approve/reject is what Bytebase protects most for agents: its /mcp accepts
 * them only with a confirmation the user signs in a form. A token outside /mcp
 * skips that check, so this tool keeps it: it is refused without form
 * elicitation, the form states exactly what is being decided, and an issue the
 * caller created cannot be approved through it.
 */

import { z } from 'zod';

import { approvalState, getIssue, getPlan, issueUrl, loadIssueContext, summarizeChecks } from '../core/issues.js';
import { issueInput, resolveIssue } from './flows.js';
import { defineTool, fail, ok, PLAN_NAME_RE, type ServerConfig, type ToolDef } from './types.js';

const principalOf = (u: { name?: string; email?: string }) => (u.email ? `users/${u.email}` : (u.name ?? ''));

/** Text others wrote, made safe for a form: one line, no control characters. */
export const oneLine = (s: string | undefined) => (s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();

/** Untrusted text for display only (e.g. an issue title): one line, capped, quoted. */
export const untrusted = (s: string | undefined, max = 200) => {
  const t = oneLine(s);
  return JSON.stringify(t.length > max ? `${t.slice(0, max)}…` : t);
};

/** Issue types Bytebase's own decide_issue accepts (role grants are refused there too). */
const DECIDABLE = new Set(['DATABASE_CHANGE', 'ACCESS_GRANT']);

export function reviewTools(cfg: ServerConfig): ToolDef[] {
  const decide = defineTool({
    name: 'bytebase_decide_issue',
    title: 'Bytebase: approve or reject an issue',
    toolset: 'review',
    rpcs: ['IssueService/GetIssue', 'IssueService/ApproveIssue', 'IssueService/RejectIssue', 'UserService/GetCurrentUser'],
    confirm: 'custom-form-only',
    coveredByInstance: 'decide_issue',
    description:
      'Approve or reject the current approval step of an issue as the signed-in user. The user must confirm in a form ' +
      '(not available in clients without form elicitation). Your own issues cannot be approved here.',
    input: {
      ...issueInput,
      decision: z.enum(['approve', 'reject']),
      comment: z.string().max(1000).optional().describe('Reason / review comment (required to reject), one line, max 1000 characters.'),
    },
    handler: async (a: { issue: string; project?: string; decision: 'approve' | 'reject'; comment?: string }, ctx) => {
      const name = await resolveIssue(ctx.catalog, a.issue, a.project);
      // The comment is submitted exactly as shown in the form.
      const userComment = oneLine(a.comment);
      if (a.decision === 'reject' && !userComment) return fail('A rejection needs a comment saying why.');
      const [c, me] = await Promise.all([loadIssueContext(ctx.client, name), ctx.client.currentUser()]);
      const appr = approvalState(c.issue, c.plan);
      if (a.decision === 'approve' && c.issue.creator && c.issue.creator === principalOf(me)) {
        return fail('You created this issue; approving your own change is not done through an agent.');
      }
      if (c.issue.type && !DECIDABLE.has(c.issue.type)) {
        return fail(`${c.issue.type} issues are decided in the Bytebase UI, not through an agent.`);
      }
      if (!appr.nextRole) return fail(`Nothing to ${a.decision}: approval status is ${appr.status}.`);
      const checks = summarizeChecks(c.checks, c.plan);
      // Trusted fields first; text others wrote (title, comment) last, quoted on one line.
      const summary = [
        `${a.decision === 'approve' ? 'APPROVE' : 'REJECT'} ${name}`,
        `as ${me.email ?? me.name}, for approval step role ${appr.nextRole}`,
        `type: ${c.issue.type ?? 'unknown'}; risk: ${c.issue.riskLevel ?? 'unknown'}`,
        `targets: ${(c.plan?.specs ?? []).flatMap((s) => s.changeDatabaseConfig?.targets ?? []).join(', ') || 'n/a'}`,
        `checks: ${checks.errors.length} error(s), ${checks.warnings.length} warning(s)`,
        issueUrl(cfg.baseUrl, name),
        `title (written by ${c.issue.creator ?? 'unknown'}): ${untrusted(c.issue.title)}`,
        userComment ? `your comment (submitted as is): ${JSON.stringify(userComment)}` : '',
      ].filter(Boolean).join('\n');
      // Bound to the issue's state: if it changes before the answer, the token no longer matches.
      const go = await ctx.confirm(summary, { name, decision: a.decision, comment: userComment, at: (c.issue as { updateTime?: string }).updateTime, approvers: c.issue.approvers });
      if (!go.ok) return fail(go.text);
      const method = a.decision === 'approve' ? 'IssueService/ApproveIssue' : 'IssueService/RejectIssue';
      // Re-read: refuse if the issue moved on while the user was deciding.
      const fresh = await ctx.client.rpc<typeof c.issue & { updateTime?: string }>('IssueService/GetIssue', { name });
      if ((fresh as { updateTime?: string }).updateTime !== (c.issue as { updateTime?: string }).updateTime) {
        return fail('The issue changed while you were deciding; look at it again (bytebase_get_issue) and retry.');
      }
      const note = 'Decided over MCP; the decision was confirmed in the MCP client.';
      const updated = await ctx.client.rpc<typeof c.issue>(method, { name, comment: userComment ? `${note}\n\n${userComment}` : note });
      return ok({ issue: name, decision: a.decision, approval: approvalState(updated, c.plan) });
    },
  });

  const comment = defineTool({
    name: 'bytebase_comment_issue',
    title: 'Bytebase: comment on an issue',
    toolset: 'review',
    rpcs: ['IssueService/CreateIssueComment'],
    description: 'Add a comment to an issue (previewed first; needs the user\'s approval).',
    input: { ...issueInput, comment: z.string().min(1).max(10000) },
    handler: async (a: { issue: string; project?: string; comment: string }, ctx) => {
      const name = await resolveIssue(ctx.catalog, a.issue, a.project);
      const res = await ctx.client.rpc<{ name?: string }>('IssueService/CreateIssueComment', {
        parent: name,
        issueComment: { comment: a.comment },
      });
      return ok({ issue: name, comment: res.name ?? 'created', url: issueUrl(cfg.baseUrl, name) });
    },
  });

  const rerun = defineTool({
    name: 'bytebase_rerun_plan_checks',
    title: 'Bytebase: re-run plan checks',
    toolset: 'review',
    rpcs: ['PlanService/RunPlanChecks', '?PlanService/GetPlanCheckRun'],
    description: 'Run Bytebase\'s plan checks (SQL review, dry run, affected rows) again for a plan or an issue\'s plan.',
    input: {
      plan: z.string().optional().describe('Plan resource name.'),
      issue: z.string().optional().describe('Or an issue reference.'),
      project: z.string().optional(),
    },
    handler: async (a: { plan?: string; issue?: string; project?: string }, ctx) => {
      let plan = a.plan;
      if (!plan && a.issue) plan = (await getIssue(ctx.client, await resolveIssue(ctx.catalog, a.issue, a.project))).plan;
      if (!plan || !PLAN_NAME_RE.test(plan)) return fail('Give a plan (projects/<p>/plans/<id>) or an issue with a plan.');
      await ctx.client.rpc('PlanService/RunPlanChecks', { name: plan });
      const p = await getPlan(ctx.client, plan).catch(() => undefined);
      return ok({ plan, started: true, counts: p?.planCheckRunStatusCount, note: 'Read the results with bytebase_get_issue / bytebase_get_plan in a few seconds.' });
    },
  });

  return [decide, comment, rerun];
}
