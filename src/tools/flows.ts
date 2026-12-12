/**
 * Issue-level flows: what an issue is, why it isn't done, and shipping a
 * change end to end (plan -> checks -> review issue) in one call.
 */

import { z } from 'zod';

import type { BytebaseClient } from '../core/client.js';
import {
  approvalState,
  diagnose,
  getChecks,
  getPlan,
  holdersOfRole,
  issueUrl,
  loadIssueContext,
  planUrl,
  summarizeChecks,
  summarizeRollout,
  type PlanCheckRun,
} from '../core/issues.js';
import type { Catalog } from '../core/catalog.js';
import { planTools } from './plans.js';
import { defineTool, fail, ISSUE_NAME_RE, ok, type ServerConfig, type ToolContext, type ToolDef } from './types.js';

/** "projects/x/issues/12", "x/12", "x#12", or "12" with project (id or title). */
export async function resolveIssue(catalog: Catalog, ref: string, project?: string): Promise<string> {
  const r = ref.trim();
  if (ISSUE_NAME_RE.test(r)) return r;
  const m = /^(?:projects\/)?([^/#\s]+)[/#](\d+)$/.exec(r);
  if (m) {
    // The project part may be an id or a title.
    const p = await catalog.resolveProject(m[1]!).catch(() => undefined);
    return `${p?.name ?? `projects/${m[1]}`}/issues/${m[2]}`;
  }
  const url = /\/projects\/([^/]+)\/issues\/(?:[^/]*-)?(\d+)/.exec(r);
  if (url) return `projects/${url[1]}/issues/${url[2]}`;
  if (/^\d+$/.test(r) && project) {
    const p = await catalog.resolveProject(project);
    return `${p.name}/issues/${r}`;
  }
  throw new Error(`"${ref}" is not an issue reference. Use projects/<project>/issues/<n>, <project>/<n>, an issue URL, or a number with project.`);
}

export const issueInput = {
  issue: z.string().describe('Issue: "projects/<project>/issues/<n>", "<project>/<n>", an issue URL, or a number with project.'),
  project: z.string().optional().describe('Project id or title, when issue is a bare number.'),
};

async function nextApprovers(ctx: ToolContext, project: string, role?: string) {
  if (!role) return undefined;
  const holders = await holdersOfRole(ctx.client, project, role, await ctx.info.getWorkspace());
  return {
    role,
    candidates: holders.members.slice(0, 20),
    ...(holders.members.length > 20 ? { more: holders.members.length - 20 } : {}),
    ...(holders.conditional ? { note: 'Some role bindings are conditional (e.g. expiring); not all candidates may qualify.' } : {}),
  };
}

async function waitForChecks(client: BytebaseClient, plan: string, seconds: number, signal: AbortSignal): Promise<PlanCheckRun | undefined> {
  const until = Date.now() + seconds * 1000;
  let run: PlanCheckRun | undefined;
  while (!signal.aborted) {
    run = await getChecks(client, plan).catch(() => undefined);
    if (run && run.status !== 'RUNNING') return run;
    if (Date.now() >= until) return run;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return run;
}

export function flowTools(cfg: ServerConfig): ToolDef[] {
  const plans = new Map(planTools(cfg).map((t) => [t.name, t]));

  const getIssue = defineTool({
    name: 'bytebase_get_issue',
    title: 'Bytebase: issue details and status',
    toolset: 'changes',
    rpcs: ['IssueService/GetIssue', '?PlanService/GetPlan', '?PlanService/GetPlanCheckRun', '?RolloutService/GetRollout', '?ProjectService/GetIamPolicy'],
    description:
      'Everything about one issue in one call: status, approval flow (each step, who decided, who can approve next), ' +
      'plan targets, plan-check errors/warnings, rollout progress per environment, and what is blocking it.',
    input: issueInput,
    handler: async ({ issue, project }: { issue: string; project?: string }, ctx) => {
      const name = await resolveIssue(ctx.catalog, issue, project);
      const c = await loadIssueContext(ctx.client, name);
      const appr = approvalState(c.issue, c.plan);
      const projectName = name.replace(/\/issues\/.*/, '');
      return ok({
        issue: c.issue.name,
        url: issueUrl(cfg.baseUrl, c.issue.name),
        title: c.issue.title,
        type: c.issue.type,
        status: c.issue.status,
        creator: c.issue.creator,
        created: c.issue.createTime,
        labels: c.issue.labels,
        riskLevel: c.issue.riskLevel,
        description: c.issue.description?.slice(0, 2000),
        approval: { ...appr, next: await nextApprovers(ctx, projectName, appr.nextRole).catch(() => undefined) },
        plan: c.plan && {
          plan: c.plan.name,
          url: planUrl(cfg.baseUrl, c.plan.name),
          targets: (c.plan.specs ?? []).flatMap((s) => s.changeDatabaseConfig?.targets ?? []),
          checks: summarizeChecks(c.checks, c.plan),
        },
        rollout: summarizeRollout(c.rollout),
        blockers: diagnose(c),
      });
    },
  });

  const whyBlocked = defineTool({
    name: 'bytebase_why_blocked',
    title: 'Bytebase: why is this issue not done?',
    toolset: 'changes',
    rpcs: ['IssueService/GetIssue', '?PlanService/GetPlan', '?PlanService/GetPlanCheckRun', '?RolloutService/GetRollout', '?ProjectService/GetIamPolicy'],
    description:
      'Explain in plain words what an issue is waiting on — failing plan checks (with the exact errors), the approval ' +
      'step and the people who can approve it, a rejection, or rollout tasks that failed or wait to be run — and the next action for each.',
    input: issueInput,
    handler: async ({ issue, project }: { issue: string; project?: string }, ctx) => {
      const name = await resolveIssue(ctx.catalog, issue, project);
      const c = await loadIssueContext(ctx.client, name);
      const blockers = diagnose(c);
      const appr = approvalState(c.issue, c.plan);
      const approvers = blockers.some((b) => b.kind === 'approval')
        ? await nextApprovers(ctx, name.replace(/\/issues\/.*/, ''), appr.nextRole).catch(() => undefined)
        : undefined;
      return ok({
        issue: c.issue.name,
        title: c.issue.title,
        status: c.issue.status,
        url: issueUrl(cfg.baseUrl, c.issue.name),
        blockers,
        ...(approvers ? { whoCanApprove: approvers } : {}),
      });
    },
  });

  const listPlans = defineTool({
    name: 'bytebase_list_plans',
    title: 'Bytebase: list plans',
    toolset: 'changes',
    rpcs: ['PlanService/ListPlans'],
    description: 'List change plans in a project (newest first), with their review issue and check status.',
    input: {
      project: z.string().describe('Project id or title.'),
      limit: z.number().int().min(1).max(100).optional().describe('Max plans (default 20).'),
    },
    handler: async ({ project, limit }: { project: string; limit?: number }, ctx) => {
      const p = await ctx.catalog.resolveProject(project);
      const res = await ctx.client.rpc<{ plans?: Array<Record<string, any>> }>('PlanService/ListPlans', {
        parent: p.name,
        pageSize: limit ?? 20,
      });
      return ok({
        project: p.name,
        plans: (res.plans ?? []).map((pl) => ({
          plan: pl.name,
          title: pl.title,
          state: pl.state,
          issue: pl.issue || undefined,
          approvalStatus: pl.approvalStatus,
          checks: pl.planCheckRunStatusCount,
          hasRollout: pl.hasRollout,
          url: planUrl(cfg.baseUrl, pl.name),
        })),
      });
    },
  });

  const create = plans.get('bytebase_create_plan')!;
  const submit = plans.get('bytebase_submit_plan_for_review')!;
  const shipChange = defineTool({
    name: 'bytebase_ship_change',
    title: 'Bytebase: ship a SQL change (plan, checks, review)',
    toolset: 'changes',
    rpcs: [...create.rpcs, 'PlanService/GetPlanCheckRun', ...submit.rpcs, '?ProjectService/GetIamPolicy'],
    tier: 'draft',
    description:
      'Propose a SQL change end to end: drafts the plan, waits for Bytebase\'s plan checks (SQL review, affected rows), ' +
      'and — only if they pass with no errors — opens the review issue, returning the checks, the issue and who must ' +
      'approve it. When it runs is up to Bytebase: its approval flow and rollout policy. A project with no approval ' +
      'rule and automatic rollout runs it right after the issue opens, so the issue is opened here only when ' +
      'BYTEBASE_ALLOW_CHANGES is set; otherwise it stops at a checked draft for bytebase_submit_plan_for_review. ' +
      'If the project uses issue labels, ask the user which to attach (bytebase_list_issue_labels) first.',
    input: {
      ...create.input,
      labels: z.array(z.string()).optional().describe('Issue labels to attach, if the project uses them.'),
      submit: z.boolean().optional().describe('Open the review issue when checks pass (default: only when BYTEBASE_ALLOW_CHANGES is set). false = stop at a checked draft.'),
      allowWarnings: z.boolean().optional().describe('Submit even when checks report warnings (default true; errors always stop).'),
      checksTimeoutSec: z.number().int().min(0).max(300).optional().describe('How long to wait for plan checks (default 60).'),
    },
    handler: async (args: Record<string, any>, ctx) => {
      const { labels, submit: doSubmit, allowWarnings, checksTimeoutSec, ...planArgs } = args;
      ctx.progress(0, 3, 'creating plan');
      const created = await create.handler(planArgs, ctx);
      if (created.isError) return created;
      const planName = JSON.parse(created.content[0]!.text).plan as string;

      ctx.progress(1, 3, 'waiting for plan checks');
      const checks = await waitForChecks(ctx.client, planName, checksTimeoutSec ?? 60, ctx.signal);
      const plan = await getPlan(ctx.client, planName).catch(() => undefined);
      const summary = summarizeChecks(checks, plan);
      const base = { plan: planName, planUrl: planUrl(cfg.baseUrl, planName), checks: summary };

      if (checks?.status === 'RUNNING' || !checks) {
        return ok({ ...base, submitted: false, note: 'Plan checks did not finish in time; the plan is a draft. Look again with bytebase_get_plan, then bytebase_submit_plan_for_review.' });
      }
      if (summary.error || summary.errors.length) {
        return ok({ ...base, submitted: false, note: 'Plan checks found errors, so no review issue was opened. Fix the SQL with bytebase_update_plan (checks re-run), then submit.' });
      }
      if (summary.warnings.length && allowWarnings === false) {
        return ok({ ...base, submitted: false, note: 'Plan checks reported warnings and allowWarnings is false; review them, then submit.' });
      }
      if (doSubmit === false || (doSubmit === undefined && !cfg.allowChanges)) {
        return ok({
          ...base,
          submitted: false,
          note:
            'Checks passed; the plan is a checked draft. Opening the review issue can start the change (Bytebase decides by its approval flow and rollout policy), ' +
            'so ask the user, then call bytebase_submit_plan_for_review.',
        });
      }
      if (doSubmit === true && !cfg.allowChanges) {
        return ok({ ...base, submitted: false, note: 'Opening the issue from here needs BYTEBASE_ALLOW_CHANGES; use bytebase_submit_plan_for_review after the user agrees.' });
      }

      ctx.progress(2, 3, 'opening review issue');
      const submitted = await submit.handler({ plan: planName, labels }, ctx);
      if (submitted.isError) return { ...submitted, content: [{ type: 'text', text: `Plan ${planName} passed checks but submitting failed: ${submitted.content[0]?.text}` }] };
      const issue = JSON.parse(submitted.content[0]!.text) as { issue: string; url: string };
      ctx.progress(3, 3, 'done');
      const c = await loadIssueContext(ctx.client, issue.issue).catch(() => undefined);
      const appr = c ? approvalState(c.issue, c.plan) : undefined;
      const ro = c?.rollout ? summarizeRollout(c.rollout) : undefined;
      const unattended = appr && (appr.status === 'SKIPPED' || (appr.status === 'APPROVED' && !appr.steps.length));
      return ok({
        ...base,
        submitted: true,
        ...(unattended
          ? { warning: 'No approval was required for this issue (approval SKIPPED). It runs as soon as its rollout policy allows — possibly already.' }
          : {}),
        ...(ro ? { rollout: ro.state } : {}),
        issue: issue.issue,
        issueUrl: issue.url,
        approval: appr && {
          status: appr.status,
          flow: appr.flow,
          steps: appr.steps.map((s) => s.role),
          next: await nextApprovers(ctx, issue.issue.replace(/\/issues\/.*/, ''), appr.nextRole).catch(() => undefined),
        },
      });
    },
  });

  return [getIssue, whyBlocked, listPlans, shipChange];
}

export { fail };
