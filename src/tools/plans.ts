/**
 * Change drafting: issues, plans and their review issues. Drafting is the
 * 'draft' tier: it creates proposals humans review in Bytebase before anything
 * runs, so it works without BYTEBASE_ALLOW_CHANGES (as in 0.2/0.3), unless the
 * workspace MCP ceiling is READ_ONLY. Ported with names and arguments unchanged.
 */

import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { defineTool, fail, ok, type ServerConfig, type TextResult, type ToolDef, PLAN_NAME_RE } from './types.js';


function requirePlanName(plan: string): string {
  if (!PLAN_NAME_RE.test(plan)) {
    throw new Error(
      `"${plan}" is not a plan resource name. Expected format: projects/{project}/plans/{plan} — this is exactly what bytebase_create_plan returns as "plan".`,
    );
  }
  return plan.split('/plans/')[0]!;
}

export function planTools(cfg: ServerConfig): ToolDef[] {
  const listIssuesTool = defineTool({
    name: 'bytebase_list_issues',
    toolset: 'changes',
    rpcs: ['ProjectService/SearchProjects', 'IssueService/SearchIssues'],
    title: 'Bytebase: list change issues',
      description:
        'List schema/data change issues in a project, with review and approval status.',
      input: {
        project: z.string().describe('Project id or title, e.g. "Salla-prod".'),
        status: z.enum(['OPEN', 'DONE', 'CANCELED']).optional(),
        limit: z.number().int().min(1).max(100).optional().describe('Default 20.'),
      },
    handler: async (args, ctx) => {
      const { client, catalog, schemas } = ctx;
      void client; void catalog; void schemas;
      const run = async ({ project, status, limit }: { project: string; status?: string; limit?: number }) => {
        const p = await catalog.resolveProject(project);
        const body: Record<string, unknown> = { parent: p.name, pageSize: limit ?? 20 };
        if (status) body.filter = `status = "${status}"`;
        const res = await client.rpc<{ issues?: any[] }>('IssueService/SearchIssues', body);
        const issues = res.issues ?? [];
        return ok({
          project: p.title,
          count: issues.length,
          issues: issues.map((i) => ({
            id: String(i.name).split('/issues/')[1],
            title: i.title,
            type: i.type,
            status: i.status,
            approvalStatus: i.approvalStatus,
            riskLevel: i.riskLevel,
            creator: i.creator,
            createdAt: i.createTime,
          })),
        });
      };
      return (run as (a: unknown) => Promise<TextResult>)(args);
    },
  });

  const createPlanTool = defineTool({
    name: 'bytebase_create_plan',
    toolset: 'changes',
    rpcs: ['DatabaseService/ListDatabases', 'SheetService/CreateSheet', 'PlanService/CreatePlan'],
    tier: 'draft',
    title: 'Bytebase: create a SQL change plan',
      description:
        'Draft a titled SQL change plan against one database: creates a Sheet (the SQL text) and a Plan ' +
        '(the proposal) in Bytebase. This does NOT open an Issue and does NOT run the SQL — a plan only ' +
        'becomes executable after a human opens it in the Bytebase UI, submits it for review, and it is ' +
        'approved, at which point Bytebase creates the rollout automatically. Available even when ' +
        'BYTEBASE_ALLOW_WRITE is unset, since nothing runs until a human approves it — this is the safe ' +
        'route for write SQL that bytebase_query blocks in read-only mode.',
      input: {
        database: z.string().describe('Database reference, e.g. "prod/aurora-prod/salla".'),
        statement: z.string().min(1).describe('The SQL to run.'),
        title: z.string().min(1).max(200).describe('Plan title, shown in the Bytebase Plans list.'),
        description: z.string().max(10000).optional().describe('Longer explanation of the change.'),
        priorBackup: z
          .boolean()
          .optional()
          .describe('Ask Bytebase to back up affected rows automatically before the change runs (default false).'),
      },
    handler: async (args, ctx) => {
      const { client, catalog, schemas } = ctx;
      void client; void catalog; void schemas;
      const run = async ({
        database,
        statement,
        title,
        description,
        priorBackup,
      }: {
        database: string;
        statement: string;
        title: string;
        description?: string;
        priorBackup?: boolean;
      }) => {
        const db = await catalog.resolveDatabase(database);
        if (!db.project) {
          return fail(
            new Error(
              `"${database}" resolved to ${db.name}, but its owning project is unknown. Run bytebase_list_databases first so it is in the catalog.`,
            ),
          );
        }

        const sheet = await client.rpc<{ name: string }>('SheetService/CreateSheet', {
          parent: db.project,
          sheet: { content: Buffer.from(statement, 'utf8').toString('base64') },
        });

        const plan = await client.rpc<{ name: string }>('PlanService/CreatePlan', {
          parent: db.project,
          plan: {
            title,
            description: description ?? '',
            specs: [
              {
                id: randomUUID(),
                changeDatabaseConfig: {
                  targets: [db.name],
                  sheet: sheet.name,
                  enablePriorBackup: priorBackup ?? false,
                },
              },
            ],
          },
        });

        const [, projectId, , planId] = plan.name.split('/');
        return ok({
          plan: plan.name,
          title,
          database: `${db.environment}/${db.instanceTitle}/${db.databaseName}`,
          url: `${cfg.baseUrl}/projects/${projectId}/plans/${planId}`,
          note: 'Draft only — no Issue was opened yet. Open the URL above in Bytebase and submit it for review to start the approval/rollout process.',
        });
      };
      return (run as (a: unknown) => Promise<TextResult>)(args);
    },
  });

  const getPlanTool = defineTool({
    name: 'bytebase_get_plan',
    toolset: 'changes',
    rpcs: ['PlanService/GetPlan', 'SheetService/GetSheet', '?IssueService/GetIssue'],
    title: 'Bytebase: get a plan',
      description:
        "Fetch a plan's title, description, target database, status, and full SQL statement " +
        '(decoded from its Sheet). Use this before bytebase_update_plan to see the current content.',
      input: {
        plan: z.string().describe('Plan resource name, e.g. "projects/my-project/plans/123".'),
      },
    handler: async (args, ctx) => {
      const { client, catalog, schemas } = ctx;
      void client; void catalog; void schemas;
      const run = async ({ plan }: { plan: string }) => {
      requirePlanName(plan);

      const current = await client.rpc<{
        name: string;
        title?: string;
        description?: string;
        state?: string;
        issue?: string;
        hasRollout?: boolean;
        specs?: { changeDatabaseConfig?: { targets?: string[]; sheet?: string } }[];
      }>('PlanService/GetPlan', { name: plan });

      const specs = current.specs ?? [];
      let statement: string | undefined;
      let targets: string[] | undefined;
      if (specs.length === 1 && specs[0]?.changeDatabaseConfig) {
        const cfg = specs[0].changeDatabaseConfig;
        targets = cfg.targets;
        if (cfg.sheet) {
          const sheet = await client.rpc<{ content?: string }>('SheetService/GetSheet', {
            name: cfg.sheet,
            raw: true,
          });
          statement = sheet.content ? Buffer.from(sheet.content, 'base64').toString('utf8') : '';
        }
      }

      return ok({
        plan: current.name,
        title: current.title,
        description: current.description,
        state: current.state,
        issue: current.issue || undefined,
        hasRollout: current.hasRollout ?? false,
        targets,
        statement,
        note:
          specs.length !== 1
            ? `This plan has ${specs.length} specs — statement omitted (only single-spec plans are decoded).`
            : undefined,
      });
    };
      return (run as (a: unknown) => Promise<TextResult>)(args);
    },
  });

  const updatePlanTool = defineTool({
    name: 'bytebase_update_plan',
    toolset: 'changes',
    rpcs: ['PlanService/GetPlan', 'PlanService/UpdatePlan', 'SheetService/CreateSheet', '?IssueService/UpdateIssue'],
    tier: 'draft',
    title: 'Bytebase: update a plan',
      description:
        "Edit a plan's title, description, and/or SQL statement — works both before and after it has been " +
        'submitted for review (title edits go to the review Issue instead of the Plan once one exists, ' +
        "matching Bytebase's own UI). Changing the statement creates a new Sheet (sheets are immutable) and " +
        'repoints the plan at it — refused once the plan has a rollout, since tasks may already reference ' +
        'the old sheet. Only supports single-spec plans — i.e. plans created by bytebase_create_plan.',
      input: {
        plan: z.string().describe('Plan resource name, e.g. "projects/my-project/plans/123".'),
        title: z.string().min(1).max(200).optional(),
        description: z.string().max(10000).optional(),
        statement: z.string().min(1).optional().describe("New SQL to replace the plan's current statement."),
      },
    handler: async (args, ctx) => {
      const { client, catalog, schemas } = ctx;
      void client; void catalog; void schemas;
      const run = async ({
        plan,
        title,
        description,
        statement,
      }: {
        plan: string;
        title?: string;
        description?: string;
        statement?: string;
      }) => {
        if (title === undefined && description === undefined && statement === undefined) {
          return fail(new Error('Nothing to update — pass at least one of title, description, statement.'));
        }
        const project = requirePlanName(plan);

        const current = await client.rpc<{
          name: string;
          state?: string;
          issue?: string;
          hasRollout?: boolean;
          specs?: { changeDatabaseConfig?: Record<string, unknown> }[];
        }>('PlanService/GetPlan', { name: plan });

        if (current.state === 'DELETED') {
          return fail(new Error('This plan is closed. Reopen it in the Bytebase UI before editing it.'));
        }

        const results: Record<string, unknown> = {};

        // Once a review Issue exists, its title is what's canonical (shown in issue
        // lists) — Bytebase's own UI patches the Issue, not the Plan, in that case.
        if (title !== undefined) {
          if (current.issue) {
            const issue = await client.rpc<{ title?: string }>('IssueService/UpdateIssue', {
              issue: { name: current.issue, title },
              updateMask: 'title',
            });
            results.title = issue.title;
          } else {
            const updated = await client.rpc<{ title?: string }>('PlanService/UpdatePlan', {
              plan: { name: plan, title },
              updateMask: 'title',
            });
            results.title = updated.title;
          }
        }

        // Description always lives on the Plan, review state notwithstanding.
        if (description !== undefined) {
          const updated = await client.rpc<{ description?: string }>('PlanService/UpdatePlan', {
            plan: { name: plan, description },
            updateMask: 'description',
          });
          results.description = updated.description;
        }

        if (statement !== undefined) {
          if (current.hasRollout) {
            return fail(
              new Error('This plan already has a rollout — its SQL can no longer be changed here.'),
            );
          }
          const specs = current.specs ?? [];
          if (specs.length !== 1 || !specs[0]?.changeDatabaseConfig) {
            return fail(
              new Error(
                'bytebase_update_plan only supports single-spec change-database plans (i.e. plans created by bytebase_create_plan).',
              ),
            );
          }
          const sheet = await client.rpc<{ name: string }>('SheetService/CreateSheet', {
            parent: project,
            sheet: { content: Buffer.from(statement, 'utf8').toString('base64') },
          });
          await client.rpc('PlanService/UpdatePlan', {
            plan: {
              name: plan,
              specs: [
                {
                  ...specs[0],
                  changeDatabaseConfig: { ...specs[0].changeDatabaseConfig, sheet: sheet.name },
                },
              ],
            },
            // Wire-JSON FieldMask is a comma-joined string, not {paths:[...]}.
            updateMask: 'specs',
          });
          results.statement = 'updated';
        }

        return ok({ plan, ...results });
      };
      return (run as (a: unknown) => Promise<TextResult>)(args);
    },
  });

  const listIssueLabelsTool = defineTool({
    name: 'bytebase_list_issue_labels',
    toolset: 'changes',
    rpcs: ['ProjectService/GetProject'],
    title: 'Bytebase: list issue labels',
      description:
        'List the issue labels a project has configured. Call this before bytebase_submit_plan_for_review ' +
        'when the project defines any labels, so the caller can offer them as choices rather than guessing ' +
        'label names — "required: true" means Bytebase will reject the issue if none are attached.',
      input: {
        project: z.string().describe('Project id or title, e.g. "Salla-prod".'),
      },
    handler: async (args, ctx) => {
      const { client, catalog, schemas } = ctx;
      void client; void catalog; void schemas;
      const run = async ({ project }: { project: string }) => {
      const p = await catalog.resolveProject(project);
      const res = await client.rpc<{
        issueLabels?: { value?: string; group?: string }[];
        forceIssueLabels?: boolean;
      }>('ProjectService/GetProject', { name: p.name });
      const labels = (res.issueLabels ?? []).map((l) => ({ value: l.value, group: l.group || undefined }));
      return ok({
        project: p.title,
        required: res.forceIssueLabels ?? false,
        count: labels.length,
        labels,
      });
    };
      return (run as (a: unknown) => Promise<TextResult>)(args);
    },
  });

  const submitPlanForReviewTool = defineTool({
    name: 'bytebase_submit_plan_for_review',
    toolset: 'changes',
    rpcs: ['PlanService/GetPlan', 'IssueService/CreateIssue'],
    tier: 'draft',
    title: 'Bytebase: submit a plan for review',
      description:
        'Open a review Issue for a Plan created with bytebase_create_plan. This is the step that actually ' +
        'starts the change: Bytebase\'s approval flow and rollout policy decide when the SQL runs — immediately, ' +
        'if the project needs no approval and rolls out automatically. Do not call this unless the user has confirmed the plan is ready to go out for review. ' +
        'If the project defines issue labels (check with bytebase_list_issue_labels first), ask the user which ' +
        'ones to attach instead of guessing.',
      input: {
        plan: z.string().describe('Plan resource name, e.g. "projects/my-project/plans/123" (returned by bytebase_create_plan).'),
        labels: z.array(z.string()).optional().describe('Labels to attach to the issue, if the project uses them.'),
      },
    handler: async (args, ctx) => {
      const { client, catalog, schemas } = ctx;
      void client; void catalog; void schemas;
      const run = async ({ plan, labels }: { plan: string; labels?: string[] }) => {
      const project = requirePlanName(plan);

      const issue = await client.rpc<{ name: string; status?: string; title?: string }>(
        'IssueService/CreateIssue',
        {
          parent: project,
          issue: {
            plan,
            status: 'OPEN',
            type: 'DATABASE_CHANGE',
            labels: labels ?? [],
          },
        },
      );

      const [, projectId, , issueId] = issue.name.split('/');
      return ok({
        issue: issue.name,
        title: issue.title,
        status: issue.status,
        url: `${cfg.baseUrl}/projects/${projectId}/issues/${issueId}`,
        note: 'Review/approval now proceeds in Bytebase; when the SQL runs depends on its approval flow and rollout policy (check with bytebase_get_issue).',
      });
    };
      return (run as (a: unknown) => Promise<TextResult>)(args);
    },
  });

  const closePlanTool = defineTool({
    name: 'bytebase_close_plan',
    toolset: 'changes',
    rpcs: ['PlanService/GetPlan', 'PlanService/UpdatePlan', 'IssueService/GetIssue', 'IssueService/BatchUpdateIssuesStatus'],
    tier: 'draft',
    title: 'Bytebase: close a plan or its review issue',
      description:
        'Cancel a change before it runs. If the plan was never submitted for review, this deletes the draft ' +
        'plan. If it was submitted (an open review Issue exists), this cancels that issue instead — mirroring ' +
        'the "Close" action in the Bytebase UI. Refuses if the plan already has an active rollout: at that ' +
        'point tasks may be running or done, and canceling them needs the Bytebase UI\'s task-level actions.',
      input: {
        plan: z.string().describe('Plan resource name, e.g. "projects/my-project/plans/123".'),
      },
    handler: async (args, ctx) => {
      const { client, catalog, schemas } = ctx;
      void client; void catalog; void schemas;
      const run = async ({ plan }: { plan: string }) => {
      const project = requirePlanName(plan);

      const current = await client.rpc<{
        name: string;
        issue?: string;
        hasRollout?: boolean;
      }>('PlanService/GetPlan', { name: plan });

      if (current.hasRollout) {
        return fail(
          new Error(
            'This plan already has an active (or completed) rollout — closing it here is not supported. Use the Bytebase UI to cancel individual tasks instead.',
          ),
        );
      }

      if (!current.issue) {
        await client.rpc('PlanService/UpdatePlan', {
          plan: { name: plan, state: 'DELETED' },
          // google.protobuf.FieldMask's wire-JSON form is a comma-joined string of
          // paths, not {paths: [...]} — that's only the in-memory JS shape.
          updateMask: 'state',
        });
        return ok({ plan, closed: 'plan', note: 'Draft plan closed (state: DELETED). It never had a review issue.' });
      }

      const issue = await client.rpc<{ name: string; status?: string }>('IssueService/GetIssue', {
        name: current.issue,
      });
      if (issue.status !== 'OPEN') {
        return fail(new Error(`Issue ${current.issue} is already ${issue.status}, not OPEN — nothing to close.`));
      }

      await client.rpc('IssueService/BatchUpdateIssuesStatus', {
        parent: project,
        issues: [issue.name],
        status: 'CANCELED',
      });
      return ok({ plan, issue: issue.name, closed: 'issue', note: 'Review issue canceled.' });
    };
      return (run as (a: unknown) => Promise<TextResult>)(args);
    },
  });

  return [listIssuesTool, createPlanTool, getPlanTool, updatePlanTool, listIssueLabelsTool, submitPlanForReviewTool, closePlanTool];
}
