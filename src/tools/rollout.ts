/**
 * Rollouts: see them, follow them, read why a task failed, and act on tasks
 * (run, retry, skip, cancel). Acting is the 'write' tier — off unless
 * BYTEBASE_ALLOW_CHANGES, and each action previews the exact tasks first.
 * Bytebase still enforces its own rules (approval done, rollout policy,
 * the caller's permissions) on every call.
 */

import { z } from 'zod';

import {
  getIssue,
  getRollout,
  latestTaskRun,
  rolloutName,
  summarizeRollout,
  type Rollout,
  type Stage,
  type Task,
} from '../core/issues.js';
import { resolveIssue } from './flows.js';
import { defineTool, fail, ok, PLAN_NAME_RE, type ServerConfig, type ToolContext, type ToolDef } from './types.js';

const target = {
  issue: z.string().optional().describe('Issue reference ("projects/<p>/issues/<n>", "<p>/<n>", URL, or number with project).'),
  plan: z.string().optional().describe('Plan resource name, "projects/<p>/plans/<n>" (instead of issue).'),
  project: z.string().optional().describe('Project id or title, when issue is a bare number.'),
};

async function resolvePlan(ctx: ToolContext, a: { issue?: string; plan?: string; project?: string }): Promise<string> {
  if (a.plan) {
    if (!PLAN_NAME_RE.test(a.plan)) throw new Error(`"${a.plan}" is not a plan name (projects/<project>/plans/<id>).`);
    return a.plan;
  }
  if (!a.issue) throw new Error('Give issue or plan.');
  const issue = await getIssue(ctx.client, await resolveIssue(ctx.catalog, a.issue, a.project));
  if (!issue.plan) throw new Error(`${issue.name} has no plan (type ${issue.type}); it has no rollout.`);
  return issue.plan;
}

function allTasks(r: Rollout): (Task & { stage: Stage })[] {
  return (r.stages ?? []).flatMap((s) => (s.tasks ?? []).map((t) => ({ ...t, stage: s })));
}

/** Tasks matching names / targets / database names, within an optional environment. */
function pickTasks(r: Rollout, opts: { environment?: string; tasks?: string[] }, statuses: string[]) {
  const env = opts.environment?.toLowerCase();
  let tasks = allTasks(r).filter((t) => statuses.includes(t.status ?? ''));
  if (env) tasks = tasks.filter((t) => (t.stage.environment ?? '').toLowerCase().endsWith(env) || t.stage.id === opts.environment);
  if (opts.tasks?.length) {
    const want = opts.tasks.map((x) => x.toLowerCase());
    tasks = tasks.filter((t) => want.some((w) => t.name.toLowerCase() === w || (t.target ?? '').toLowerCase() === w || (t.target ?? '').toLowerCase().endsWith(`/${w}`)));
  } else if (!env) {
    // Default: the first stage that has any matching task (stages run in order).
    const first = tasks[0]?.stage.name;
    tasks = tasks.filter((t) => t.stage.name === first);
  }
  return tasks;
}

function byStage<T extends { stage: Stage; name: string }>(tasks: T[]) {
  const m = new Map<string, T[]>();
  for (const t of tasks) m.set(t.stage.name, [...(m.get(t.stage.name) ?? []), t]);
  return m;
}

const describeTasks = (tasks: (Task & { stage: Stage })[]) =>
  tasks.map((t) => `- ${t.stage.environment ?? t.stage.id}: ${t.target ?? t.name} (${t.status})`).join('\n');

export function rolloutTools(_cfg: ServerConfig): ToolDef[] {
  const getRolloutTool = defineTool({
    name: 'bytebase_get_rollout',
    title: 'Bytebase: rollout status',
    toolset: 'rollout',
    rpcs: ['RolloutService/GetRollout', '?IssueService/GetIssue'],
    description: 'Rollout of an issue or plan: each environment stage with its tasks (database, status, skip reason).',
    input: target,
    handler: async (a: { issue?: string; plan?: string; project?: string }, ctx) => {
      const plan = await resolvePlan(ctx, a);
      const r = await getRollout(ctx.client, plan);
      if (!r) return ok({ plan, rollout: null, note: 'No rollout yet: it is created after approval (or with bytebase_run_tasks).' });
      return ok(summarizeRollout(r));
    },
  });

  const watch = defineTool({
    name: 'bytebase_watch_rollout',
    title: 'Bytebase: follow a rollout until it settles',
    toolset: 'rollout',
    rpcs: ['RolloutService/GetRollout', '?IssueService/GetIssue'],
    description:
      'Poll a rollout until no task is running (done, failed, or waiting for someone), reporting progress. ' +
      'Returns the final state and, for failed tasks, the error.',
    input: {
      ...target,
      timeoutSec: z.number().int().min(5).max(900).optional().describe('Stop waiting after this many seconds (default 180).'),
      intervalSec: z.number().int().min(2).max(60).optional().describe('Seconds between polls (default 5).'),
    },
    handler: async (a: { issue?: string; plan?: string; project?: string; timeoutSec?: number; intervalSec?: number }, ctx) => {
      const plan = await resolvePlan(ctx, a);
      const until = Date.now() + (a.timeoutSec ?? 180) * 1000;
      let polls = 0;
      for (;;) {
        const r = await getRollout(ctx.client, plan);
        if (!r) return ok({ plan, rollout: null, note: 'No rollout yet.' });
        const tasks = allTasks(r);
        const settled = tasks.filter((t) => ['DONE', 'SKIPPED', 'FAILED', 'CANCELED'].includes(t.status ?? '')).length;
        ctx.progress(settled, tasks.length, `${settled}/${tasks.length} tasks settled`);
        const active = tasks.some((t) => t.status === 'RUNNING' || t.status === 'PENDING');
        polls++;
        if (!active || Date.now() >= until || ctx.signal.aborted) {
          const summary = summarizeRollout(r)!;
          const failed = tasks.filter((t) => t.status === 'FAILED');
          const errors = await Promise.all(
            failed.slice(0, 5).map(async (t) => ({ task: t.name, target: t.target, error: (await latestTaskRun(ctx.client, t.name).catch(() => undefined))?.detail })),
          );
          return ok({
            ...summary,
            settled: !active,
            polls,
            ...(errors.length ? { failures: errors } : {}),
            ...(active ? { note: 'Still running when the wait ended; call again to keep following.' } : {}),
          });
        }
        await new Promise((res) => setTimeout(res, (a.intervalSec ?? 5) * 1000));
      }
    },
  });

  const taskLog = defineTool({
    name: 'bytebase_task_log',
    title: 'Bytebase: why did a task fail?',
    toolset: 'rollout',
    rpcs: ['RolloutService/GetRollout', 'RolloutService/ListTaskRuns', 'RolloutService/GetTaskRunLog', '?IssueService/GetIssue'],
    description:
      'The latest run of a rollout task — its status, error detail and execution log (statements, backups, retries). ' +
      'Without task, picks the first failed task.',
    input: { ...target, task: z.string().optional().describe('Task resource name, or the database (target) it runs on.') },
    handler: async (a: { issue?: string; plan?: string; project?: string; task?: string }, ctx) => {
      const plan = await resolvePlan(ctx, a);
      const r = await getRollout(ctx.client, plan);
      if (!r) return fail('No rollout yet.');
      const tasks = allTasks(r);
      const t = a.task
        ? tasks.find((x) => x.name === a.task || x.target === a.task || (x.target ?? '').endsWith(`/${a.task}`))
        : tasks.find((x) => x.status === 'FAILED') ?? tasks.find((x) => x.status === 'RUNNING');
      if (!t) return fail(a.task ? `No task matches "${a.task}".` : 'No failed or running task; name one with task.');
      const run = await latestTaskRun(ctx.client, t.name);
      if (!run) return ok({ task: t.name, target: t.target, status: t.status, note: 'This task has never run.' });
      const log = await ctx.client.rpc<{ entries?: Array<Record<string, any>> }>('RolloutService/GetTaskRunLog', { parent: run.name }).catch(() => ({ entries: [] }));
      const entries = (log.entries ?? []).slice(-40).map((e) => {
        const { type, logTime, replicaId: _r, ...rest } = e;
        const body = Object.values(rest)[0] as Record<string, any> | undefined;
        return { type, time: logTime, ...(body?.error ? { error: body.error } : {}), ...(body ? { detail: JSON.stringify(body).slice(0, 400) } : {}) };
      });
      return ok({
        task: t.name,
        target: t.target,
        environment: t.stage.environment,
        taskStatus: t.status,
        run: run.name,
        runStatus: run.status,
        detail: run.detail,
        startTime: run.startTime,
        ...(run.schedulerInfo?.waitingCause ? { waitingOn: run.schedulerInfo.waitingCause } : {}),
        log: entries,
      });
    },
  });

  const runTasks = defineTool({
    name: 'bytebase_run_tasks',
    title: 'Bytebase: run or retry rollout tasks',
    toolset: 'rollout',
    rpcs: ['RolloutService/GetRollout', 'RolloutService/BatchRunTasks', '?RolloutService/CreateRollout', '?IssueService/GetIssue'],
    confirm: 'custom',
    description:
      'Run the tasks of a rollout stage that have not started, failed or were canceled (creates the rollout first if the ' +
      'approved plan has none). Default: the first stage with such tasks; narrow with environment or tasks. Previews ' +
      'the exact tasks and needs the user\'s approval. Bytebase still requires approval and its rollout policy.',
    input: {
      ...target,
      environment: z.string().optional().describe('Environment of the stage, e.g. "prod" (default: first runnable stage).'),
      tasks: z.array(z.string()).optional().describe('Only these tasks (resource names or database names).'),
      skipPriorBackup: z.boolean().optional().describe('Skip the prior backup for this run, if the plan enabled it.'),
    },
    handler: async (a: { issue?: string; plan?: string; project?: string; environment?: string; tasks?: string[]; skipPriorBackup?: boolean }, ctx) => {
      const plan = await resolvePlan(ctx, a);
      let r = await getRollout(ctx.client, plan);
      if (!r) {
        const go = await ctx.confirm(`Create the rollout for ${plan} (all environment stages). Tasks are not run by this step.`, { create: plan });
        if (!go.ok) return { content: [{ type: 'text', text: go.text }], isError: !go.text.startsWith('PREVIEW') };
        r = await ctx.client.rpc<Rollout>('RolloutService/CreateRollout', { parent: plan });
        return ok({ created: r.name, ...summarizeRollout(r), note: 'Rollout created. Call bytebase_run_tasks again to run tasks.' });
      }
      const tasks = pickTasks(r, a, ['NOT_STARTED', 'FAILED', 'CANCELED']);
      if (!tasks.length) return fail('No runnable tasks (not started / failed / canceled) match. See bytebase_get_rollout.');
      const names = tasks.map((t) => t.name).sort();
      const go = await ctx.confirm(
        `Run ${tasks.length} task(s) of ${rolloutName(plan)}${a.skipPriorBackup ? ' WITHOUT prior backup' : ''}:\n${describeTasks(tasks)}`,
        names,
      );
      if (!go.ok) return { content: [{ type: 'text', text: go.text }], isError: !go.text.startsWith('PREVIEW') };
      const started: string[] = [];
      for (const [stage, ts] of byStage(tasks)) {
        await ctx.client.rpc('RolloutService/BatchRunTasks', {
          parent: stage,
          tasks: ts.map((t) => t.name),
          ...(a.skipPriorBackup ? { skipPriorBackup: true } : {}),
        });
        started.push(...ts.map((t) => t.target ?? t.name));
      }
      return ok({ started, note: 'Started. Follow with bytebase_watch_rollout.' });
    },
  });

  const skipTasks = defineTool({
    name: 'bytebase_skip_tasks',
    title: 'Bytebase: skip rollout tasks',
    toolset: 'rollout',
    rpcs: ['RolloutService/GetRollout', 'RolloutService/BatchSkipTasks', '?IssueService/GetIssue'],
    confirm: 'custom',
    description: 'Mark rollout tasks as skipped (they will not run), with a reason. Previews the exact tasks; needs approval.',
    input: {
      ...target,
      environment: z.string().optional(),
      tasks: z.array(z.string()).optional().describe('Tasks (resource names or database names); default: the first stage\'s pending ones.'),
      reason: z.string().min(1).describe('Why they are skipped (recorded in Bytebase).'),
    },
    handler: async (a: { issue?: string; plan?: string; project?: string; environment?: string; tasks?: string[]; reason: string }, ctx) => {
      const plan = await resolvePlan(ctx, a);
      const r = await getRollout(ctx.client, plan);
      if (!r) return fail('No rollout yet.');
      const tasks = pickTasks(r, a, ['NOT_STARTED', 'FAILED', 'CANCELED', 'PENDING']);
      if (!tasks.length) return fail('No skippable tasks match.');
      const go = await ctx.confirm(`Skip ${tasks.length} task(s) (reason: ${a.reason}):\n${describeTasks(tasks)}`, tasks.map((t) => t.name).sort());
      if (!go.ok) return { content: [{ type: 'text', text: go.text }], isError: !go.text.startsWith('PREVIEW') };
      for (const [stage, ts] of byStage(tasks)) {
        await ctx.client.rpc('RolloutService/BatchSkipTasks', { parent: stage, tasks: ts.map((t) => t.name), reason: a.reason });
      }
      return ok({ skipped: tasks.map((t) => t.target ?? t.name) });
    },
  });

  const cancelTasks = defineTool({
    name: 'bytebase_cancel_tasks',
    title: 'Bytebase: cancel running rollout tasks',
    toolset: 'rollout',
    rpcs: ['RolloutService/GetRollout', 'RolloutService/ListTaskRuns', 'RolloutService/BatchCancelTaskRuns', '?IssueService/GetIssue'],
    confirm: 'custom',
    description: 'Cancel the running/pending runs of rollout tasks. Previews the exact runs; needs approval.',
    input: { ...target, environment: z.string().optional(), tasks: z.array(z.string()).optional() },
    handler: async (a: { issue?: string; plan?: string; project?: string; environment?: string; tasks?: string[] }, ctx) => {
      const plan = await resolvePlan(ctx, a);
      const r = await getRollout(ctx.client, plan);
      if (!r) return fail('No rollout yet.');
      const tasks = pickTasks(r, a, ['RUNNING', 'PENDING']);
      const runs = (
        await Promise.all(tasks.map(async (t) => ({ t, run: await latestTaskRun(ctx.client, t.name).catch(() => undefined) })))
      ).filter((x) => x.run && ['RUNNING', 'PENDING', 'AVAILABLE'].includes(x.run.status ?? ''));
      if (!runs.length) return fail('No running task runs match.');
      const go = await ctx.confirm(`Cancel ${runs.length} running task run(s):\n${describeTasks(runs.map((x) => x.t))}`, runs.map((x) => x.run!.name).sort());
      if (!go.ok) return { content: [{ type: 'text', text: go.text }], isError: !go.text.startsWith('PREVIEW') };
      const byTask = new Map<string, string[]>();
      for (const { t, run } of runs) byTask.set(t.name, [...(byTask.get(t.name) ?? []), run!.name]);
      for (const [task, taskRuns] of byTask) await ctx.client.rpc('RolloutService/BatchCancelTaskRuns', { parent: task, taskRuns });
      return ok({ canceled: runs.map((x) => x.t.target ?? x.t.name) });
    },
  });

  return [getRolloutTool, watch, taskLog, runTasks, skipTasks, cancelTasks];
}
