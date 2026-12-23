// Error mapping for `tools/call`: turns a thrown error into the redactable
// record of an error ToolResult, and decides when a thrown Graph refusal
// invalidates the Page token a call resolved (the C1 invalidate-on-190 hook).

import { z } from 'zod';

import {
  errorMessageOf,
  isPageTokenDead,
  SavedRepliesError,
  usageOfGraphError,
  type PageResolver,
  type ToolResult,
  type ToolSpec,
} from '../core/index.js';
import {
  errorResult,
  PLAN_IN_PROGRESS_MESSAGE,
  shapeResult,
  WriteGateError,
  type ArgumentIssue,
  type ErrorResult,
  type ShapeOptions,
} from '../mcp/index.js';
import { graphErrorResult } from '../tools/index.js';

/**
 * Wrap the shared {@link PageResolver} for ONE call so the hub knows which
 * Page(s) the handler resolved a token for. The registry's cache would otherwise
 * keep serving a Page token Graph has already refused until its TTL expires
 * (15 min), and every retry the model makes in that window fails the same way:
 * no handler reports a dead token back, so the hub does it on their behalf.
 *
 * Invalidating a Page whose token is a configured override is harmless — the
 * registry returns an override before consulting the cache, so nothing is lost.
 */
export function trackResolvedPages(pages: PageResolver): {
  readonly pages: PageResolver;
  readonly resolved: ReadonlySet<string>;
} {
  const resolved = new Set<string>();
  return {
    pages: {
      resolvePage: async (profile) => {
        const page = await pages.resolvePage(profile);
        resolved.add(page.pageId);
        return page;
      },
      invalidate: (pageId) => {
        pages.invalidate(pageId);
      },
    },
    resolved,
  };
}

/**
 * Whether a thrown error proves the resolved Page token worthless: core/auth's
 * {@link isPageTokenDead} (190, 102, or 100 with a stale-object subcode — the
 * resolver cache's own CC-AUTH-7 signal) on the error or anywhere down its
 * `cause` chain, bounded at depth 4. A tool that re-words a Graph refusal into
 * its own error keeps the original as `cause`; reading only the top level would
 * leave that dead token cached for the rest of its TTL. Anything else says
 * nothing about the Page token and leaves the cache alone.
 */
export function invalidatesPageToken(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current !== undefined; depth += 1) {
    if (isPageTokenDead(current)) return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

/**
 * The compact usage figures of the response a Graph error was raised for — the
 * percentage of each bucket Meta reported — or `undefined` when that response
 * carried none. Only the parsed percentages ship: the raw header bag is
 * unbounded and adds nothing the model can act on.
 */
function usageRecord(err: unknown): Record<string, number> | undefined {
  const snapshot = usageOfGraphError(err);
  if (snapshot === undefined) return undefined;
  const usage: Record<string, number> = {};
  if (snapshot.appUsagePct !== undefined) usage['appUsagePct'] = snapshot.appUsagePct;
  if (snapshot.businessUseCasePct !== undefined) {
    usage['businessUseCasePct'] = snapshot.businessUseCasePct;
  }
  if (snapshot.adsInsightsThrottlePct !== undefined) {
    usage['adsInsightsThrottlePct'] = snapshot.adsInsightsThrottlePct;
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

// ---------------------------------------------------------------------------
// Did you mean
// ---------------------------------------------------------------------------

/** Longest name compared; a longer one is not a typo, and the comparison is O(n*m). */
const MAX_COMPARED_NAME = 64;

/** Suggestions offered per unknown name. */
const MAX_SUGGESTIONS = 3;

/**
 * Argument names that mean the same thing on different tools, which edit distance
 * cannot connect. Only names the called tool really has are ever suggested.
 */
const ARGUMENT_SYNONYMS: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries({
    page: ['profile'],
    page_id: ['profile'],
    comment_id: ['comment_ids', 'object_id'],
    comment_ids: ['comment_id'],
    post_id: ['object_id', 'posts', 'post_ids'],
    post_ids: ['posts', 'post_id'],
    object_id: ['post_id', 'comment_id'],
    psid: ['psids', 'recipient_id', 'user_id'],
    recipient_id: ['psid', 'user_id'],
    user_id: ['psid', 'recipient_id'],
    text: ['message'],
    message: ['text'],
    cursor: ['after'],
    next_cursor: ['after'],
    count: ['limit'],
  }),
);

/** Lower snake case, so `commentId` and `comment-id` compare as `comment_id`. */
function normalizeName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll('-', '_')
    .toLowerCase();
}

/** Levenshtein distance. */
function editDistance(a: string, b: string): number {
  // Every index below is in range; the fallback only satisfies the index check.
  const at = (cells: readonly number[], i: number): number => cells[i] ?? Infinity;
  let previous = Array.from({ length: b.length + 1 }, (_v, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const substitution = at(previous, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1);
      row.push(Math.min(substitution, at(previous, j) + 1, at(row, j - 1) + 1));
    }
    previous = row;
  }
  return at(previous, b.length);
}

/** Whether two names differ by no more than a typo (about one edit in four letters). */
function isTypoOf(a: string, b: string): boolean {
  return editDistance(a, b) <= Math.max(1, Math.floor(Math.min(a.length, b.length) / 4));
}

/**
 * The tool's own arguments an unknown one probably meant: synonyms, then typos. A
 * typo of a deprecated name suggests the current one.
 */
function suggestArguments(
  unknown: string,
  known: readonly string[],
  aliases: Readonly<Record<string, string>>,
): string[] {
  if (unknown.length > MAX_COMPARED_NAME) return [];
  const name = normalizeName(unknown);
  const synonyms = ARGUMENT_SYNONYMS.get(name) ?? [];
  const typos = [
    ...known.filter((candidate) => isTypoOf(name, candidate)),
    ...Object.entries(aliases)
      .filter(([old]) => isTypoOf(name, old))
      .map(([, current]) => current),
  ];
  return [...new Set([...synonyms.filter((s) => known.includes(s)), ...typos])].slice(
    0,
    MAX_SUGGESTIONS,
  );
}

/** The words of a tool name without the shared prefix, plurals folded. */
function toolWords(name: string): string[] {
  return normalizeName(name)
    .replace(/^facebook_/, '')
    .split('_')
    .filter((word) => word.length > 0)
    .map((word) => (word.length > 3 ? word.replace(/s$/, '') : word));
}

/**
 * The available tools an unknown name probably meant: ranked by the share of
 * words in common (`get_insights` ~ `get_posts_insights`), typos counting as a
 * full match. A deprecated name is matched too, and suggests the current one.
 */
function suggestTools(
  unknown: string,
  available: readonly string[],
  aliases: ReadonlyMap<string, string>,
): string[] {
  if (unknown.length > MAX_COMPARED_NAME) return [];
  const words = toolWords(unknown);
  const joined = words.join('_');
  if (joined === '') return [];
  const ranked = [...available, ...aliases.keys()]
    .map((candidate) => {
      const own = toolWords(candidate);
      const shared = own.filter((word) => words.includes(word)).length;
      const score = isTypoOf(joined, own.join('_'))
        ? 1
        : shared / Math.max(own.length, words.length);
      return { tool: aliases.get(candidate) ?? candidate, score };
    })
    .filter(({ score }) => score >= 0.5)
    .sort((a, b) => b.score - a.score)
    .map(({ tool }) => tool);
  return [...new Set(ranked)].slice(0, MAX_SUGGESTIONS);
}

// ---------------------------------------------------------------------------
// Refusals of the call itself
// ---------------------------------------------------------------------------

/**
 * A call to a name no package defines. `available` is the ADVERTISED tools only,
 * and `aliases` maps their deprecated names to them.
 */
export function unknownToolRecord(
  name: string,
  available: readonly string[],
  aliases: ReadonlyMap<string, string> = new Map(),
): ErrorResult {
  const didYouMean = suggestTools(name, available, aliases);
  return errorResult(
    'unknown_tool',
    `unknown tool: ${name}`,
    didYouMean.length > 0 ? { didYouMean } : {},
  );
}

/** A call whose `arguments` is not an object; `got` names its shape, not its content. */
export function malformedCallRecord(tool: string, got: string): ErrorResult {
  return errorResult(
    'invalid_arguments',
    `invalid call to ${tool}: \`arguments\` must be an object of named ` +
      `parameters (or omitted), got ${got}. Nothing was run; resend the ` +
      'call with an object.',
    { issues: [{ path: '', problem: `got ${got}`, expected: 'object' }] },
  );
}

/** The current top-level argument names of a tool, read off its Zod object schema. */
function argumentNamesOf(spec: ToolSpec | undefined): readonly string[] {
  const schema: unknown = spec?.inputSchema;
  if (!(schema instanceof z.ZodObject)) return [];
  const aliases = spec?.argumentAliases ?? {};
  return Object.keys(schema.shape).filter((name) => !Object.hasOwn(aliases, name));
}

/** The type or allowed values a Zod issue names, when it names any. */
function expectedOf(issue: z.core.$ZodIssue): string | undefined {
  if (issue.code === 'invalid_type') return issue.expected;
  if (issue.code === 'invalid_value') return issue.values.map(String).join(' | ');
  if (issue.code === 'invalid_union') {
    const options = issue.errors.flatMap((branch) =>
      branch.slice(0, 1).map((inner) => expectedOf(inner)),
    );
    const named = [...new Set(options.filter((o) => o !== undefined))];
    return named.length > 0 ? named.join(' | ') : undefined;
  }
  return undefined;
}

/**
 * The record of a refused argument parse. Zod's own messages are kept (they carry
 * the per-argument guidance the tools wrote) without the JSON-in-a-string of
 * `ZodError.message`. Zod names keys and types, never the rejected value.
 */
function invalidArgumentsRecord(
  err: z.ZodError,
  spec: ToolSpec | undefined,
): ErrorResult {
  const known = argumentNamesOf(spec);
  const suggestions = new Set<string>();
  let unknownArgument = false;
  const issues = err.issues.flatMap((issue): ArgumentIssue[] => {
    const path = issue.path.map(String).join('.');
    if (issue.code === 'unrecognized_keys') {
      unknownArgument = true;
      return issue.keys.map((key) => {
        // Only the tool's own top-level names are known here.
        const similar =
          path === '' ? suggestArguments(key, known, spec?.argumentAliases ?? {}) : [];
        for (const name of similar) suggestions.add(name);
        return {
          path: path === '' ? key : `${path}.${key}`,
          problem: `Unrecognized key: "${key}"`,
          ...(similar.length > 0
            ? { hint: `Did you mean ${similar.map((s) => `\`${s}\``).join(' or ')}?` }
            : {}),
        };
      });
    }
    const expected = expectedOf(issue);
    return [
      { path, problem: issue.message, ...(expected !== undefined ? { expected } : {}) },
    ];
  });
  const summary = issues
    .map(({ path, problem, hint }) => {
      const line = path === '' ? problem : `${path}: ${problem}`;
      return hint === undefined ? line : `${line}. ${hint}`;
    })
    .join('; ');
  const target = spec === undefined ? '' : ` for ${spec.name}`;
  return errorResult(
    unknownArgument ? 'unknown_argument' : 'invalid_arguments',
    `invalid arguments${target}: ${summary}`,
    {
      issues,
      ...(suggestions.size > 0 ? { didYouMean: [...suggestions] } : {}),
    },
  );
}

/**
 * Turn a thrown error into the unified envelope ({@link ErrorResult}) of an error
 * `ToolResult`. `spec` is the tool that was called; it names the tool in an
 * argument refusal and supplies the names to suggest. The record is redacted
 * downstream by {@link shapeResult}, never here.
 *
 * The F06 classification is flattened onto the record rather than nested: the
 * operator SENTENCE lands on `action` as before, and the decisions the model has
 * to make — is this worth retrying, what should it run next, how long is the
 * cool-down — ship as their own fields. Prose alone forces the model to infer
 * "do NOT retry" from wording; `retryable: false` and `nextTool` state it.
 */
export function buildErrorRecord(err: unknown, spec?: ToolSpec): ErrorResult {
  if (err instanceof z.ZodError) return invalidArgumentsRecord(err, spec);
  const message = errorMessageOf(err);
  if (err instanceof WriteGateError) {
    return errorResult(err.code, message, {
      tool: err.tool,
      tier: err.tier,
      // The catalogue advice for this code is to preview again, which is the
      // duplicate write the gate just refused to cause.
      ...(err.message === PLAN_IN_PROGRESS_MESSAGE
        ? { action: 'Wait for the result of the call that is applying this plan.' }
        : {}),
    });
  }
  if (err instanceof SavedRepliesError) return errorResult(err.code, message);
  const graph = graphErrorResult(err);
  if (graph !== undefined) {
    // The usage figures of the refusing response. A throttle sends the model
    // to facebook_usage, but that tool probes `/me` — a different call that
    // may land in a different bucket, or be refused by the same throttle — so
    // only this response names the bucket that refused THIS call.
    const usage = usageRecord(err);
    return { ...graph, error: message, ...(usage !== undefined ? { usage } : {}) };
  }
  return errorResult('tool_error', message);
}

// ---------------------------------------------------------------------------
// Advice this deployment can follow (C10, ARC-04)
// ---------------------------------------------------------------------------

/** Which tools this deployment runs. */
export interface ToolAvailability {
  /** Whether tools/list advertises `name`. */
  readonly isAdvertised: (name: string) => boolean;
  /** The names that exist but that the operator configuration leaves out. */
  readonly disabled: Pick<ReadonlySet<string>, 'has'>;
}

/** The server-written advice of an error record; `error` may quote Facebook. */
const ADVICE_FIELDS = ['action', 'operatorText', 'hint'] as const;

/**
 * Make the advice of an error record fit this deployment. The layers that write
 * it do not know which tools are enabled, so a `nextTool` that is not advertised
 * is dropped here.
 *
 * Prose that names a disabled tool is kept word for word and `action` gains a
 * sentence saying so. Rewriting it could lose the part that matters: "do NOT
 * retry; verify via X first" still forbids the retry when X is not there.
 *
 * Returns the same object when nothing has to change.
 */
export function withFollowableAdvice(
  record: Readonly<Record<string, unknown>>,
  tools: ToolAvailability,
): Readonly<Record<string, unknown>> {
  const missing = new Set<string>();
  const { nextTool, ...rest } = record;
  const dropNext = typeof nextTool === 'string' && !tools.isAdvertised(nextTool);
  if (dropNext) missing.add(nextTool);
  for (const field of ADVICE_FIELDS) {
    const text = record[field];
    if (typeof text !== 'string') continue;
    for (const name of text.match(/\bfacebook_[a-z0-9_]+/g) ?? []) {
      if (tools.disabled.has(name)) missing.add(name);
    }
  }
  if (missing.size === 0) return record;
  const note =
    `Not available in this deployment: ${[...missing].join(', ')}. If a check needs it, ` +
    'do not skip the check: look on Facebook itself, or ask the operator to enable the tool.';
  const action = record['action'];
  return {
    ...(dropNext ? rest : record),
    action: typeof action === 'string' ? `${action} ${note}` : note,
  };
}

/**
 * {@link withFollowableAdvice} for an error result a tool shaped itself instead of
 * throwing. A changed record is shaped again, so the size budget still holds; any
 * other result passes through untouched.
 */
export function followableToolResult(
  result: ToolResult,
  tools: ToolAvailability,
  options: ShapeOptions,
): ToolResult {
  const [block, ...more] = result.content;
  if (
    result.isError !== true ||
    result.structuredContent !== undefined ||
    block?.type !== 'text' ||
    more.length > 0
  ) {
    return result;
  }
  let record: unknown;
  try {
    record = JSON.parse(block.text);
  } catch {
    return result; // plain text carries no `nextTool`
  }
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    return result;
  }
  const followable = withFollowableAdvice(record as Record<string, unknown>, tools);
  return followable === record
    ? result
    : shapeResult(followable, { ...options, isError: true });
}
