// The Send API refusal of a conversation that another app controls (Conversation
// Routing, formerly the Handover Protocol; also the Meta Business Agent).
//
// NOT CONFIRMED LIVE. Developers report code 10 with subcode 2018300 and the text
// "another app is controlling this thread now". Whether the Business Agent answers
// with the same subcode is not known, so anything else keeps its generic error.

import { GraphApiError } from '../core/index.js';
import type { ErrorAction } from '../core/index.js';

const THREAD_OWNED_SUBCODE = 2018300;

/** True when Meta refused the send because another app controls the thread. */
export function isThreadOwnerError(err: unknown): boolean {
  if (!(err instanceof GraphApiError) || err.action?.category === 'ambiguous') {
    return false;
  }
  return (
    err.subcode === THREAD_OWNED_SUBCODE ||
    /another app is controlling this thread/i.test(err.message)
  );
}

export const THREAD_OWNER_ACTION: ErrorAction = {
  category: 'permission',
  retryable: false,
  operatorText:
    'Another app or an automation such as the Meta Business Agent controls this ' +
    'conversation, so nothing was delivered. Do not retry. Ask a Page admin to release ' +
    'the conversation or to change the default app under Conversation Routing in the ' +
    'Page settings; until then a person can answer in the Page inbox.',
};
