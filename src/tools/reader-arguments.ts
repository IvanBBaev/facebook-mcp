// What the reader tools and facebook_get_activity_since share: the report of an
// argument that is refused inside the handler, after the schema accepted it.

import { z } from 'zod';

/**
 * Refuse one argument as `invalid_arguments`, naming it, like any other failed
 * input check. A plain `Error` would answer `tool_error`, and a `GraphApiError`
 * would say that Facebook refused a request it never received.
 */
export function refuseArgument(argument: string, message: string): never {
  throw new z.ZodRealError([
    { code: 'custom', path: [argument], message, input: undefined },
  ]);
}
