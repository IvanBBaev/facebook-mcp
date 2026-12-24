// The error of ONE row or section of an insights result (task L2.insights, C01).
//
// A failed post must not sink the table it is in, so its error is data in a
// successful result. It speaks the same language as an error result: `code` is a
// string from the error catalogue and Graph's number is `graphCode`.

import { GraphApiError } from '../../core/index.js';
import { InsightsArgumentError } from './window.js';

export interface RowError {
  readonly code: 'graph_error' | 'request_failed' | 'invalid_arguments';
  /** Graph's numeric code; absent when Facebook sent none or was not asked. */
  readonly graphCode?: number;
  readonly message: string;
  readonly retryable?: boolean;
  /** What to do next. */
  readonly hint?: string;
}

/** Describe a caught failure. Non-positive Graph codes are local sentinels. */
export function rowErrorOf(err: unknown): RowError {
  const message = err instanceof Error ? err.message : String(err);
  if (!(err instanceof GraphApiError)) return { code: 'request_failed', message };
  const advice =
    err.action !== undefined
      ? { retryable: err.action.retryable, hint: err.action.operatorText }
      : {};
  if (err instanceof InsightsArgumentError) {
    return { code: 'invalid_arguments', message, ...advice };
  }
  return err.code > 0
    ? { code: 'graph_error', graphCode: err.code, message, ...advice }
    : { code: 'request_failed', message, ...advice };
}
