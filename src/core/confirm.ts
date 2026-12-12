/**
 * Confirming a change with the user before it runs.
 *
 * With a client that supports form elicitation, the user answers a form the
 * client shows; the model cannot answer it. Without one, a write returns a
 * preview and a short-lived token bound to the exact operation (tool + args):
 * the model has to show the preview and call again with the token. That stops
 * blind one-shot writes but cannot prove a human saw it, so the operations
 * Bytebase itself only runs on a signed user confirmation (approving or
 * rejecting an issue) refuse without a form, as Bytebase does.
 */

import { createHash, randomBytes } from 'node:crypto';

export type Elicit = (params: {
  message: string;
  requestedSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
}) => Promise<{ action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }>;

export type ConfirmMode = 'preview-or-form' | 'form-only';

const TOKEN_TTL_MS = 5 * 60_000;
const SECRET = randomBytes(32);
const issued = new Map<string, number>();

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function tokenFor(tool: string, args: Record<string, unknown>): string {
  const { confirm_token: _ignored, ...rest } = args;
  return createHash('sha256').update(SECRET).update(tool).update(canonical(rest)).digest('base64url').slice(0, 22);
}

export type ConfirmOutcome = { ok: true } | { ok: false; text: string };

export async function confirmChange(opts: {
  tool: string;
  args: Record<string, unknown>;
  /** What will happen, in plain words, shown to the user. */
  summary: string;
  elicit?: Elicit;
  mode: ConfirmMode;
}): Promise<ConfirmOutcome> {
  if (opts.elicit) {
    const answer = await opts.elicit({
      message: `${opts.summary}\n\nProceed?`,
      requestedSchema: {
        type: 'object',
        properties: { confirm: { type: 'boolean', title: 'Proceed with this change', default: false } },
        required: ['confirm'],
      },
    });
    if (answer.action === 'accept' && answer.content?.confirm === true) return { ok: true };
    return { ok: false, text: `Not done: the user did not confirm (${answer.action}).` };
  }
  if (opts.mode === 'form-only') {
    return {
      ok: false,
      text:
        'Not done: this operation needs the user to confirm it in a form, and this MCP client does not support ' +
        'form elicitation. Do it in the Bytebase UI instead.',
    };
  }
  const expected = tokenFor(opts.tool, opts.args);
  const given = opts.args.confirm_token;
  const at = issued.get(expected);
  if (given === expected && at && Date.now() - at < TOKEN_TTL_MS) {
    issued.delete(expected);
    return { ok: true };
  }
  issued.set(expected, Date.now());
  return {
    ok: false,
    text:
      `PREVIEW — nothing has changed yet.\n${opts.summary}\n\n` +
      `Show this to the user and ask for approval. If they approve, call ${opts.tool} again with the same ` +
      `arguments plus confirm_token="${expected}" (valid 5 minutes).`,
  };
}
