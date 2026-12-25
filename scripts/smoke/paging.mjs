// Reading a whole listing for a sweeper.
//
// A missing `nextCursor` does not always mean the end. When a page is over the
// result budget the server drops its last rows, withdraws the cursor and says
// `truncated` (src/mcp/result.ts): the same page has to be asked for again with a
// smaller limit. A sweeper that took such a page for the last one would call a
// dirty Page or ad account clean.

/** Calls per allowed page, so repeats with a smaller limit cannot run forever. */
const CALLS_PER_PAGE = 4;

/**
 * Walk one cursor-paginated tool and return every row read. A page that had to be
 * repeated yields its first rows again, so the caller must tolerate a repeated id.
 *
 * `end` says how the walk finished:
 *   - `end`:   the listing was read to its end;
 *   - `bound`: `maxPages` full pages of rows were read and there are more;
 *   - `cut`:   rows were withheld and a smaller page did not help.
 *
 * @param {(tool: string, args: object) => Promise<any>} callTool
 * @param {{tool: string, args: object, pageSize: number, maxPages: number}} request
 * @param {(result: any) => readonly any[]} rowsOf
 * @returns {Promise<{rows: any[], end: 'end' | 'bound' | 'cut'}>}
 */
export async function readListing(callTool, { tool, args, pageSize, maxPages }, rowsOf) {
  const rows = [];
  let limit = pageSize;
  let after;
  let passed = 0;
  for (let call = 0; call < maxPages * CALLS_PER_PAGE; call += 1) {
    const result = await callTool(tool, {
      ...args,
      limit,
      ...(after === undefined ? {} : { after }),
    });
    const page = rowsOf(result);
    rows.push(...page);
    const next = result.nextCursor ?? undefined;
    if (next !== undefined) {
      after = next;
      passed += limit;
      if (passed >= pageSize * maxPages) return { rows, end: 'bound' };
      continue;
    }
    if (result.truncated !== true && result._truncation === undefined) {
      return { rows, end: 'end' };
    }
    if (limit === 1) return { rows, end: 'cut' };
    // The rows that fitted are the best guess; always at least one fewer.
    limit = Math.max(1, Math.min(limit - 1, page.length || Math.floor(limit / 2)));
  }
  return { rows, end: 'bound' };
}
