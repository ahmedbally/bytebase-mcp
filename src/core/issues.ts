/**
 * An issue with everything around it: its plan, the plan's checks, the
 * rollout, the approval flow and who can act next, plus a plain diagnosis of
 * what it is waiting on. Shapes are those of Bytebase 3.20–3.25 (Issue, Plan,
 * PlanCheckRun, Rollout are unchanged across them); fields a version lacks are
 * read defensively (e.g. Issue.approvalStatus is 3.21+, Plan has it earlier).
 */

import type { BytebaseClient } from './client.js';
import { BytebaseError } from './client.js';

export interface Approver {
  status?: string;
  principal?: string;
}
export interface Issue {
  name: string;
  title?: string;
  description?: string;
  type?: string;
  status?: string;
  approvers?: Approver[];
  approvalTemplate?: { flow?: { roles?: string[] }; title?: string; description?: string };
  approvalStatus?: string;
  creator?: string;
  createTime?: string;
  plan?: string;
  labels?: string[];
  riskLevel?: string;
  draft?: boolean;
}
export interface Plan {
  name: string;
  title?: string;
  state?: string;
  issue?: string;
  specs?: { id: string; changeDatabaseConfig?: { targets?: string[]; sheet?: string; release?: string } }[];
  planCheckRunStatusCount?: Record<string, number>;
  hasRollout?: boolean;
  approvalStatus?: string;
}
export interface CheckResult {
  status?: string;
  title?: string;
  content?: string;
  code?: number;
  target?: string;
  sqlReviewReport?: { startPosition?: { line?: number; column?: number } };
  sqlSummaryReport?: { affectedRows?: string | number; statementTypes?: string[] };
}
export interface PlanCheckRun {
  name: string;
  status?: string;
  results?: CheckResult[];
  error?: string;
}
export interface Task {
  name: string;
  specId?: string;
  status?: string;
  skippedReason?: string;
  type?: string;
  target?: string;
  runTime?: string;
}
export interface Stage {
  name: string;
  id?: string;
  environment?: string;
  tasks?: Task[];
}
export interface Rollout {
  name: string;
  title?: string;
  stages?: Stage[];
}
export interface TaskRun {
  name: string;
  creator?: string;
  status?: string;
  detail?: string;
  startTime?: string;
  updateTime?: string;
  schedulerInfo?: { waitingCause?: Record<string, unknown> };
}

export const issueUrl = (base: string, issue: string) => {
  const [, p, , n] = issue.split('/');
  return `${base}/projects/${p}/issues/${n}`;
};
export const planUrl = (base: string, plan: string) => {
  const [, p, , n] = plan.split('/');
  return `${base}/projects/${p}/plans/${n}`;
};

export const rolloutName = (plan: string) => `${plan}/rollout`;
export const stageOf = (task: string) => task.replace(/\/tasks\/[^/]+$/, '');

const isNotFound = (err: unknown) =>
  err instanceof BytebaseError && (err.httpStatus === 404 || err.code === 'not_found');

export async function getIssue(client: BytebaseClient, name: string): Promise<Issue> {
  return client.rpc<Issue>('IssueService/GetIssue', { name });
}

export async function getPlan(client: BytebaseClient, name: string): Promise<Plan> {
  return client.rpc<Plan>('PlanService/GetPlan', { name });
}

export async function getChecks(client: BytebaseClient, plan: string): Promise<PlanCheckRun | undefined> {
  try {
    return await client.rpc<PlanCheckRun>('PlanService/GetPlanCheckRun', { name: `${plan}/planCheckRun` });
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
}

export async function getRollout(client: BytebaseClient, plan: string): Promise<Rollout | undefined> {
  try {
    return await client.rpc<Rollout>('RolloutService/GetRollout', { name: rolloutName(plan) });
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
}

export async function latestTaskRun(client: BytebaseClient, task: string): Promise<TaskRun | undefined> {
  const res = await client.rpc<{ taskRuns?: TaskRun[] }>('RolloutService/ListTaskRuns', { parent: task, pageSize: 20 });
  const runs = res.taskRuns ?? [];
  return runs.sort((a, b) => String(b.startTime ?? b.updateTime ?? '').localeCompare(String(a.startTime ?? a.updateTime ?? '')))[0];
}

/** Roles of the approval flow, the step it is at, and who decided each step. */
export function approvalState(issue: Issue, plan?: Plan) {
  const roles = issue.approvalTemplate?.flow?.roles ?? [];
  const approvers = issue.approvers ?? [];
  const status = issue.approvalStatus ?? plan?.approvalStatus ?? (roles.length ? 'PENDING' : 'APPROVAL_STATUS_UNSPECIFIED');
  const rejected = approvers.find((a) => a.status === 'REJECTED');
  const step = approvers.filter((a) => a.status === 'APPROVED').length;
  return {
    status,
    flow: issue.approvalTemplate?.title,
    steps: roles.map((role, i) => ({
      role,
      decidedBy: approvers[i]?.principal,
      decision: approvers[i]?.status,
    })),
    rejectedBy: rejected?.principal,
    nextRole: !rejected && step < roles.length && status !== 'APPROVED' && status !== 'SKIPPED' ? roles[step] : undefined,
  };
}

/** Who holds a role in a project (project bindings plus workspace-level ones). */
export async function holdersOfRole(client: BytebaseClient, project: string, role: string, workspace?: string) {
  type Policy = { bindings?: { role?: string; members?: string[]; condition?: { expression?: string } }[] };
  const sources: Promise<Policy | undefined>[] = [
    client.rpc<Policy>('ProjectService/GetIamPolicy', { resource: project }).catch(() => undefined),
  ];
  if (workspace) sources.push(client.rpc<Policy>('WorkspaceService/GetIamPolicy', { resource: workspace }).catch(() => undefined));
  const members = new Set<string>();
  let conditional = false;
  for (const policy of await Promise.all(sources)) {
    for (const b of policy?.bindings ?? []) {
      if (b.role !== role) continue;
      if (b.condition?.expression) conditional = true;
      for (const m of b.members ?? []) members.add(m);
    }
  }
  return { members: [...members], conditional };
}

export function summarizeChecks(run?: PlanCheckRun, plan?: Plan) {
  const results = run?.results ?? [];
  const errors = results.filter((r) => r.status === 'ERROR');
  const warnings = results.filter((r) => r.status === 'WARNING');
  const affected = results
    .map((r) => Number(r.sqlSummaryReport?.affectedRows ?? NaN))
    .filter((n) => Number.isFinite(n))
    .reduce((a, b) => a + b, 0);
  const fmt = (r: CheckResult) => ({
    title: r.title,
    detail: r.content,
    code: r.code,
    target: r.target,
    line: r.sqlReviewReport?.startPosition?.line,
  });
  return {
    status: run?.status ?? (plan?.planCheckRunStatusCount ? 'see counts' : 'not run'),
    counts: plan?.planCheckRunStatusCount,
    error: run?.error || undefined,
    errors: errors.map(fmt),
    warnings: warnings.map(fmt),
    ...(affected ? { estimatedAffectedRows: affected } : {}),
  };
}

export function summarizeRollout(rollout?: Rollout) {
  if (!rollout) return undefined;
  const stages = (rollout.stages ?? []).map((s) => {
    const counts: Record<string, number> = {};
    for (const t of s.tasks ?? []) counts[t.status ?? 'UNKNOWN'] = (counts[t.status ?? 'UNKNOWN'] ?? 0) + 1;
    return {
      stage: s.name,
      environment: s.environment,
      counts,
      tasks: (s.tasks ?? []).map((t) => ({ task: t.name, target: t.target, status: t.status, ...(t.skippedReason ? { skippedReason: t.skippedReason } : {}) })),
    };
  });
  const all = stages.flatMap((s) => s.tasks);
  const done = all.length > 0 && all.every((t) => t.status === 'DONE' || t.status === 'SKIPPED');
  const failed = all.filter((t) => t.status === 'FAILED');
  const running = all.filter((t) => t.status === 'RUNNING' || t.status === 'PENDING');
  return {
    rollout: rollout.name,
    state: failed.length ? 'FAILED' : done ? 'DONE' : running.length ? 'RUNNING' : 'WAITING',
    stages,
  };
}

export interface IssueContext {
  issue: Issue;
  plan?: Plan;
  checks?: PlanCheckRun;
  rollout?: Rollout;
}

export async function loadIssueContext(client: BytebaseClient, issueName: string): Promise<IssueContext> {
  const issue = await getIssue(client, issueName);
  if (!issue.plan) return { issue };
  const plan = await getPlan(client, issue.plan);
  const [checks, rollout] = await Promise.all([
    getChecks(client, plan.name).catch(() => undefined),
    plan.hasRollout === false ? Promise.resolve(undefined) : getRollout(client, plan.name).catch(() => undefined),
  ]);
  return { issue, plan, checks, rollout };
}

export interface Blocker {
  kind: 'closed' | 'draft' | 'checks' | 'approval' | 'rejected' | 'rollout' | 'none';
  detail: string;
  next?: string;
}

/**
 * Why the issue isn't done, in the order Bytebase gates it: open -> checks ->
 * approval -> rollout. `approverHint` is filled in by the caller (it needs
 * IAM lookups) for the approval case.
 */
export function diagnose(ctx: IssueContext): Blocker[] {
  const { issue, plan, checks, rollout } = ctx;
  const out: Blocker[] = [];
  if (issue.status === 'CANCELED') return [{ kind: 'closed', detail: 'The issue was canceled.' }];
  // Since 3.13 review and rollout are separate: an issue is DONE once its
  // review is, while its rollout may still have tasks to run.
  const rolloutState = summarizeRollout(rollout)?.state;
  if (issue.status === 'DONE' && (!rollout || rolloutState === 'DONE')) {
    return [{ kind: 'none', detail: rollout ? 'Reviewed and rolled out.' : 'The issue is done.' }];
  }
  if (issue.draft) out.push({ kind: 'draft', detail: 'The issue is still a draft.', next: 'Publish it in the Bytebase UI.' });

  const sum = summarizeChecks(checks, plan);
  if (checks?.status === 'RUNNING') {
    out.push({ kind: 'checks', detail: 'Plan checks are still running.', next: 'Wait, then look again.' });
  } else if (sum.error || sum.errors.length) {
    out.push({
      kind: 'checks',
      detail: `Plan checks report ${sum.errors.length} error(s)${sum.error ? ` (${sum.error})` : ''}: ${sum.errors
        .slice(0, 5)
        .map((e) => `${e.title}${e.line ? ` @line ${e.line}` : ''}${e.detail ? ` — ${e.detail}` : ''}`)
        .join('; ')}`,
      next: 'Fix the SQL with bytebase_update_plan (checks re-run), or have the project allow it.',
    });
  }

  const appr = approvalState(issue, plan);
  if (appr.rejectedBy) {
    out.push({
      kind: 'rejected',
      detail: `Rejected by ${appr.rejectedBy}.`,
      next: 'Address the feedback, update the plan, then re-request review in Bytebase.',
    });
  } else if (appr.nextRole) {
    out.push({
      kind: 'approval',
      detail: `Waiting for approval step ${appr.steps.findIndex((s) => !s.decision) + 1} of ${appr.steps.length}: role ${appr.nextRole}.`,
      next: 'Someone with that role approves it in the Bytebase UI (or bytebase_decide_issue, review toolset).',
    });
  } else if (appr.status === 'CHECKING') {
    out.push({ kind: 'approval', detail: 'Bytebase is still finding the approval flow (CHECKING).', next: 'Wait a few seconds.' });
  }

  const ro = summarizeRollout(rollout);
  if (ro) {
    const failed = ro.stages.flatMap((s) => s.tasks.filter((t) => t.status === 'FAILED'));
    const waiting = ro.stages.find((s) => s.tasks.some((t) => t.status === 'NOT_STARTED'));
    if (failed.length) {
      out.push({
        kind: 'rollout',
        detail: `${failed.length} task(s) failed: ${failed.map((t) => t.target ?? t.task).join(', ')}.`,
        next: 'Read the error with bytebase_task_log, fix, then retry with bytebase_run_tasks or skip (rollout toolset), or in the UI.',
      });
    } else if (ro.state === 'RUNNING') {
      out.push({ kind: 'rollout', detail: 'Tasks are running.', next: 'Follow with bytebase_watch_rollout (rollout toolset), or in the UI.' });
    } else if (waiting && (issue.status === 'DONE' || !out.some((b) => b.kind === 'approval' || b.kind === 'checks' || b.kind === 'rejected'))) {
      out.push({
        kind: 'rollout',
        detail: `Stage ${waiting.environment ?? waiting.stage} has tasks not started — they wait for someone to run them (manual rollout policy).`,
        next: 'Run them in the UI, or with bytebase_run_tasks (rollout toolset).',
      });
    }
  } else if (plan && !out.length && appr.status === 'APPROVED') {
    out.push({ kind: 'rollout', detail: 'Approved, but no rollout exists yet.', next: 'Create and run it in the UI, or with bytebase_run_tasks (rollout toolset).' });
  }
  if (!out.length) out.push({ kind: 'none', detail: 'Nothing is blocking it right now.' });
  return out;
}
