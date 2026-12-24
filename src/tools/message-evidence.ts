// What a human is shown before the Page reaches a person in Messenger (SEC-03),
// and the typed refusal when another app owns the thread. Used by the send,
// reaction and attachment-upload tools of `./messages.ts`.
//
// Evidence values are untrusted unless marked: a name is chosen by its owner and
// the text can be steered by whatever the model has read. The gate masks secrets
// and escapes hidden characters (`../mcp/evidence.ts`).

import type { ResolvedPage, ToolContext, ToolResult } from '../core/index.js';
import type { WriteEvidence } from '../core/types.js';
import {
  listConversations,
  type MessageRecord,
  type OutboundAttachment,
} from '../api/messaging.js';
import { isThreadOwnerError } from '../api/thread-owner.js';
import { MAX_EVIDENCE_VALUE_CHARS, plainLine } from '../mcp/evidence.js';
import { shapeResult } from '../mcp/index.js';
import { graphErrorResult, shapeOptionsOf } from './shared.js';

/** One short item plus these fills the gate's limit of 12, with one left to say what is cut. */
const MAX_TEXT_PARTS = 10;

/**
 * A long value as consecutive items. The gate cuts one item at 200 characters,
 * and an approver who sees only the start of a message has not seen the message.
 * Lengths are taken after escaping, so hidden characters cannot push text out.
 */
export function textEvidence(label: string, text: string): WriteEvidence[] {
  const parts: string[] = [];
  let rest = Array.from(text);
  while (rest.length > 0 && parts.length < MAX_TEXT_PARTS) {
    let size = Math.min(rest.length, MAX_EVIDENCE_VALUE_CHARS);
    while (
      size > 1 &&
      plainLine(rest.slice(0, size).join('')).length > MAX_EVIDENCE_VALUE_CHARS
    ) {
      size = Math.max(1, Math.floor(size * 0.8));
    }
    parts.push(rest.slice(0, size).join(''));
    rest = rest.slice(size);
  }
  const items: WriteEvidence[] = parts.map((value, index) => ({
    label: parts.length > 1 ? `${label}, part ${String(index + 1)}` : label,
    value,
  }));
  if (rest.length > 0) {
    items.push({
      label: 'NOT SHOWN',
      value: `the last ${String(rest.length)} characters of: ${label}`,
      trusted: true,
    });
  }
  return items;
}

/** The attachment a send or an upload hands to Meta: its whole URL, or its id. */
export function attachmentEvidence(
  attachment: OutboundAttachment | { readonly url: string },
): WriteEvidence[] {
  return 'url' in attachment
    ? textEvidence('Attachment URL', attachment.url)
    : [{ label: 'Attachment id', value: attachment.attachmentId }];
}

/** Who receives the message; `undefined` says that the name is not known. */
export function recipientEvidence(name: string | undefined): WriteEvidence {
  return name !== undefined
    ? { label: 'Recipient name', value: name }
    : { label: 'Recipient name', value: 'not known to the server', trusted: true };
}

/** The recipient's name as the probed messages carry it. */
function nameInThread(
  thread: readonly MessageRecord[],
  recipientId: string,
): string | undefined {
  return thread
    .flatMap((message) => [
      ...(message.from !== undefined ? [message.from] : []),
      ...message.to,
    ])
    .find((person) => person.id === recipientId && person.name !== undefined)?.name;
}

/**
 * The recipient's name: from the thread already read, else, for a bare PSID, from
 * the conversation with that person. Evidence only, so a failed read answers
 * `undefined` and never blocks the preview. An apply reads nothing: the approver
 * is shown the evidence stored with the plan.
 */
export async function recipientName(
  ctx: ToolContext,
  resolved: ResolvedPage,
  target: {
    readonly recipientId: string;
    readonly thread?: readonly MessageRecord[];
  },
  applying: boolean,
): Promise<string | undefined> {
  if (target.thread !== undefined) return nameInThread(target.thread, target.recipientId);
  if (applying) return undefined;
  try {
    const page = await listConversations(ctx.fbRequest, {
      pageId: resolved.pageId,
      userId: target.recipientId,
      token: resolved.token,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      page: { limit: 1 },
    });
    return page.data
      .flatMap((conversation) => conversation.participants)
      .find((person) => person.id === target.recipientId)?.name;
  } catch {
    return undefined;
  }
}

/**
 * Run a write and shape the thread-ownership refusal as a typed result. Every
 * other failure is rethrown for the server's own mapper. `verified: false` says
 * that the error signature has not been confirmed on a live thread.
 */
export async function withThreadOwnerRefusal(
  ctx: ToolContext,
  run: () => Promise<ToolResult>,
): Promise<ToolResult> {
  try {
    return await run();
  } catch (err) {
    if (!isThreadOwnerError(err)) throw err;
    return shapeResult(
      {
        applied: false,
        ...graphErrorResult(err),
        reason: 'thread_owned_by_other_app',
        verified: false,
      },
      { ...shapeOptionsOf(ctx), isError: true },
    );
  }
}

/** Whether a call asks to perform a previewed plan, so its evidence is already stored. */
export function isApply(input: {
  readonly apply?: boolean;
  readonly plan_id?: string;
}): boolean {
  return input.apply === true && input.plan_id !== undefined;
}

/**
 * Says before the apply that a human will be asked, and what is missing when no
 * operator token is set: then only a client prompt can approve, if it has one.
 */
export function sendApprovalWarning(ctx: ToolContext): string {
  return (
    'Every send needs a human’s approval, whatever FB_WRITE_MODE says: apply it once ' +
    'without confirm_token and the client asks its user.' +
    (ctx.settings.confirmToken === undefined
      ? ' FB_CONFIRM_TOKEN is not set, so a client that cannot show the prompt cannot ' +
        'send: the operator must set it and restart the server.'
      : ' If the client cannot ask, the refusal says what the operator must supply.')
  );
}
