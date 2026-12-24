// The reads behind what a person sees before approving a comment delete or a
// private reply (SEC-03): who wrote the target, when, and what it says.
//
// Best effort by contract. These reads only inform the approver, so a refusal
// yields fewer excerpts and never an error: the gate's own state read decides
// whether the write may go on. The text and the names are UNTRUSTED; the write
// gate escapes, cuts and wraps them.

import type { FbRequestFn } from '../core/index.js';

import type { CommentScope } from './comments.js';

/** Comments one preview quotes; a larger sweep says how many were left out. */
export const MAX_EVIDENCE_READS = 10;

/** `from` needs pages_read_user_content for visitors; Graph omits it otherwise. */
const EXCERPT_FIELDS = 'id,message,created_time,from{id,name}';

/** What one comment or post says and who wrote it. */
export interface TargetExcerpt {
  readonly message?: string;
  readonly authorName?: string;
  readonly createdTime?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Read the excerpts of up to {@link MAX_EVIDENCE_READS} comments or posts, in
 * order. Stops at the first failed read, because a permission or a rate limit
 * would refuse the rest too. An id missing from the result was not read. Only a
 * cancellation by the caller is thrown.
 */
export async function readTargetExcerpts(
  fbRequest: FbRequestFn,
  input: { readonly ids: readonly string[] } & CommentScope,
): Promise<ReadonlyMap<string, TargetExcerpt>> {
  const excerpts = new Map<string, TargetExcerpt>();
  for (const id of [...new Set(input.ids)].slice(0, MAX_EVIDENCE_READS)) {
    try {
      const res = await fbRequest<unknown>({
        protocol: 'json',
        method: 'GET',
        host: 'graph',
        path: `/${id}`,
        params: { fields: EXCERPT_FIELDS },
        token: input.token,
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      const node = isRecord(res.data) ? res.data : {};
      const from = isRecord(node.from) ? node.from : {};
      excerpts.set(id, {
        ...(typeof node.message === 'string' ? { message: node.message } : {}),
        ...(typeof from.name === 'string' ? { authorName: from.name } : {}),
        ...(typeof node.created_time === 'string'
          ? { createdTime: node.created_time }
          : {}),
      });
    } catch (err) {
      if (input.signal?.aborted === true) throw err;
      break;
    }
  }
  return excerpts;
}
