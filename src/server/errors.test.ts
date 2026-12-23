// The unified error envelope as the hub builds it (C01): typed codes for refused
// arguments, unknown tools and gate refusals, their suggestions, and the
// catalogue in docs/error-catalog.md held against the code table.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import {
  createRedactor,
  SavedRepliesError,
  type ToolContext,
  type ToolSpec,
} from '../core/index.js';
import {
  defineTool,
  ERROR_CODES,
  PLAN_IN_PROGRESS_MESSAGE,
  shapeResult,
  WriteGateError,
  type ErrorResult,
} from '../mcp/index.js';
import {
  buildErrorRecord,
  followableToolResult,
  malformedCallRecord,
  unknownToolRecord,
  withFollowableAdvice,
  type ToolAvailability,
} from './errors.js';

/** This file compiles to `build/server/`, so the root is two levels up. */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const NO_CONTEXT = {} as ToolContext;

function probe(shape: z.ZodRawShape): ToolSpec {
  return defineTool({
    name: 'facebook_probe',
    description: 'Test-only.',
    inputSchema: z.object(shape),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: () => Promise.resolve({ content: [] }),
  });
}

/** The record of the refusal the real strict parse raises for `args`. */
async function refusal(shape: z.ZodRawShape, args: unknown): Promise<ErrorResult> {
  const spec = probe(shape);
  const err: unknown = await spec.handler(args, NO_CONTEXT).then(
    () => assert.fail('expected the arguments to be refused'),
    (e: unknown) => e,
  );
  return buildErrorRecord(err, spec);
}

test('a wrong argument type is invalid_arguments with structured issues', async () => {
  const record = await refusal(
    {
      fields: z.array(z.string()),
      mode: z.enum(['a', 'b']),
      target: z.union([z.string(), z.array(z.string())]),
      window: z.object({ since: z.string() }),
    },
    { fields: 'id', mode: 'c', target: 7, window: { since: 1 } },
  );
  assert.equal(record.code, 'invalid_arguments');
  assert.equal(record.category, 'validation');
  assert.equal(record.retryable, false);
  assert.match(String(record.action), /issues/);
  assert.ok(!('didYouMean' in record));
  assert.deepEqual(
    record.issues?.map(({ path, expected }) => [path, expected]),
    [
      ['fields', 'array'],
      ['mode', 'a | b'],
      ['target', 'string | array'],
      ['window.since', 'string'],
    ],
  );
  // Prose, not JSON inside a JSON string.
  assert.match(record.error, /^invalid arguments for facebook_probe: fields: /);
  assert.doesNotMatch(record.error, /[[{]\n/);
});

test('a tool-written message survives in the error and the issue, without the value', async () => {
  const record = await refusal(
    { video_id: z.string().regex(/^\d+$/, 'Expected the bare VIDEO id (digits only).') },
    { video_id: 'sensitive-value' },
  );
  assert.match(record.error, /VIDEO id \(digits only\)/);
  assert.equal(record.issues?.[0]?.problem, 'Expected the bare VIDEO id (digits only).');
  assert.doesNotMatch(JSON.stringify(record), /sensitive-value/);
});

test('an unknown argument is unknown_argument and names the likely ones', async () => {
  const text = z.string().optional();
  const cases: readonly [z.ZodRawShape, string, readonly string[] | undefined][] = [
    // Synonyms, which no edit distance connects.
    [{ profile: text, limit: text }, 'page', ['profile']],
    [{ object_id: text }, 'post_id', ['object_id']],
    [{ after: text }, 'nextCursor', ['after']],
    // Typos and spelling conventions.
    [{ message: text }, 'mesage', ['message']],
    [{ post_id: text }, 'postId', ['post_id']],
    // A synonym the tool does not have is not suggested, nor is a wild guess.
    [{ limit: text }, 'page', undefined],
    [{ limit: text }, 'zzzzzz', undefined],
    [{ limit: text }, 'constructor', undefined],
    [{ limit: text }, 'l'.repeat(5_000), undefined],
  ];
  for (const [shape, key, expected] of cases) {
    const record = await refusal(shape, { [key]: 'x' });
    assert.equal(record.code, 'unknown_argument', key.slice(0, 20));
    assert.deepEqual(record.didYouMean, expected, key.slice(0, 20));
    assert.equal(record.issues?.[0]?.path, key);
    assert.equal(record.issues?.[0]?.hint !== undefined, expected !== undefined);
  }
});

test('a misnamed required argument reports the unknown name and the missing one', async () => {
  const record = await refusal({ comment_ids: z.array(z.string()) }, { comment_id: 'x' });
  assert.equal(record.code, 'unknown_argument');
  assert.deepEqual(record.didYouMean, ['comment_ids']);
  assert.deepEqual(record.issues?.map(({ path }) => path).sort(), [
    'comment_id',
    'comment_ids',
  ]);
});

test('an unknown nested key keeps its path and gets no top-level suggestion', async () => {
  const record = await refusal(
    { window: z.object({ since: z.string() }).strict(), profile: z.string().optional() },
    { window: { since: 'x', page: 'y' } },
  );
  assert.equal(record.code, 'unknown_argument');
  assert.equal(record.issues?.[0]?.path, 'window.page');
  assert.ok(!('didYouMean' in record));
});

test('an issue on the whole call, or with no nameable type, still reads cleanly', async () => {
  const whole = await refusal({ limit: z.string().optional() }, null);
  assert.equal(whole.issues?.[0]?.path, '');
  assert.match(whole.error, /^invalid arguments for facebook_probe: Invalid input/);

  const union = await refusal(
    { id: z.union([z.string().regex(/^a/), z.string().regex(/^b/)]) },
    { id: 'c' },
  );
  assert.equal(union.issues?.[0]?.path, 'id');
  assert.ok(!('expected' in (union.issues?.[0] ?? {})));
});

test('an argument refusal without a spec is still typed', () => {
  const parsed = z.object({ a: z.string() }).strict().safeParse({ a: 1, b: 2 });
  assert.ok(!parsed.success);
  const record = buildErrorRecord(parsed.error);
  assert.equal(record.code, 'unknown_argument');
  assert.match(record.error, /^invalid arguments: /);
});

test('a credential sent as an argument NAME is redacted from the refusal', async () => {
  const token = 'EAAtestPlaceholderToken0123456789';
  const record = await refusal({ limit: z.string().optional() }, { [token]: 'x' });
  const text = shapeResult(record, {
    maxResultChars: 100_000,
    redactor: createRedactor(),
    isError: true,
  }).content[0]?.text;
  assert.equal(text?.includes(token), false);
});

test('an unknown tool suggests similar available tools, best first', () => {
  const tools = [
    'facebook_list_posts',
    'facebook_get_posts_insights',
    'facebook_page_insights',
    'facebook_whoami',
  ];
  const suggested = (name: string): readonly string[] | undefined =>
    unknownToolRecord(name, tools).didYouMean;
  assert.equal(suggested('facebook_get_insights')?.[0], 'facebook_get_posts_insights');
  assert.deepEqual(suggested('list_posts'), ['facebook_list_posts']);
  assert.deepEqual(suggested('facebook_whoamy'), ['facebook_whoami']);
  assert.equal(suggested('facebook_zzz'), undefined);
  assert.equal(suggested('facebook_'), undefined);
  assert.equal(suggested('x'.repeat(5_000)), undefined);

  const record = unknownToolRecord('facebook_zzz', tools);
  assert.equal(record.code, 'unknown_tool');
  assert.equal(record.error, 'unknown tool: facebook_zzz');
  assert.equal(record.retryable, false);
});

test('a call whose arguments are not an object names the shape as an issue', () => {
  const record = malformedCallRecord('facebook_probe', 'an array');
  assert.equal(record.code, 'invalid_arguments');
  assert.deepEqual(record.issues, [
    { path: '', problem: 'got an array', expected: 'object' },
  ]);
});

test('a gate refusal says what to do; a plan in progress is never told to preview again', () => {
  const at = { tool: 'facebook_probe', tier: 'irreversible' } as const;
  const expired = buildErrorRecord(new WriteGateError('plan_expired', 'expired', at));
  assert.deepEqual(expired, {
    error: 'expired',
    code: 'plan_expired',
    category: 'validation',
    retryable: false,
    action: ERROR_CODES.plan_expired.action,
    tool: 'facebook_probe',
    tier: 'irreversible',
  });

  const busy = buildErrorRecord(
    new WriteGateError('plan_not_found', PLAN_IN_PROGRESS_MESSAGE, at),
  );
  assert.equal(busy.code, 'plan_not_found');
  assert.match(String(busy.action), /Wait for the result/);
  assert.doesNotMatch(String(busy.action), /preview/i);
});

test('a saved-replies refusal keeps its code and gains a category', () => {
  const record = buildErrorRecord(new SavedRepliesError('not_found', 'no such reply'));
  assert.deepEqual(record, {
    error: 'no such reply',
    code: 'not_found',
    category: 'not_found',
    retryable: false,
  });
});

test('docs/error-catalog.md lists exactly the codes the server can send', () => {
  const catalog = readFileSync(join(REPO_ROOT, 'docs', 'error-catalog.md'), 'utf8');
  const section = /## Error codes\n([\s\S]*?)\n## /.exec(catalog)?.[1] ?? '';
  const rows = section
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .map((line) =>
      line
        .slice(1, -1)
        .split('|')
        .slice(0, 3)
        .map((c) => c.trim().replaceAll('`', '')),
    );
  assert.deepEqual(
    rows,
    Object.entries(ERROR_CODES).map(([code, info]) => [
      code,
      info.category ?? '—',
      info.retryable === undefined ? '—' : info.retryable ? 'yes' : 'no',
    ]),
    'docs/error-catalog.md drifted from ERROR_CODES — run `npm run metadata`',
  );
});

// ---------------------------------------------------------------------------
// Advice this deployment can follow (C10, ARC-04)
// ---------------------------------------------------------------------------

/** facebook_usage is on, facebook_list_posts and facebook_list_stories are off. */
const AVAILABILITY: ToolAvailability = {
  isAdvertised: (name) => name === 'facebook_usage',
  disabled: new Set(['facebook_list_posts', 'facebook_list_stories']),
};

test('advice that names only enabled tools is returned untouched', () => {
  for (const record of [
    { error: 'x', nextTool: 'facebook_usage', action: 'Check facebook_usage.' },
    { error: 'x' },
    // Not a tool of this server, so nothing is known to be missing.
    { error: 'x', action: 'Set facebook_page_id.' },
    // `error` may quote Facebook or a Page visitor: it is not our advice.
    { error: 'they wrote facebook_list_posts' },
  ]) {
    assert.equal(withFollowableAdvice(record, AVAILABILITY), record);
  }
});

test('a nextTool that is not advertised is dropped and the safety advice survives', () => {
  const action =
    'Do NOT retry blindly; verify via facebook_list_posts first, then decide.';
  const record = {
    error: 'x',
    retryable: false,
    nextTool: 'facebook_list_posts',
    action,
  };
  const out = withFollowableAdvice(record, AVAILABILITY);
  assert.ok(!('nextTool' in out));
  assert.equal(out['retryable'], false);
  const advice = String(out['action']);
  assert.ok(advice.startsWith(`${action} `), 'the original advice is kept verbatim');
  assert.match(
    advice,
    /Not available in this deployment: facebook_list_posts\. .*do not skip the check/,
  );
  assert.equal(record.nextTool, 'facebook_list_posts', 'the input is not mutated');
});

test('a disabled tool named only in prose is flagged and an enabled nextTool stays', () => {
  const hint = 'Check facebook_list_stories before doing anything else.';
  const out = withFollowableAdvice(
    { error: 'x', nextTool: 'facebook_usage', hint },
    AVAILABILITY,
  );
  assert.equal(out['nextTool'], 'facebook_usage');
  assert.equal(out['hint'], hint);
  assert.match(String(out['action']), /^Not available .*: facebook_list_stories\./);
});

test('a shaped error result is corrected within its size budget; others pass through', () => {
  const options = { maxResultChars: 1_000, redactor: createRedactor() };
  const bad = { error: 'x'.repeat(850), nextTool: 'facebook_list_posts' };
  const text = (value: string) => ({ type: 'text' as const, text: value });

  const out = followableToolResult(
    { content: [text(JSON.stringify(bad))], isError: true },
    AVAILABILITY,
    options,
  );
  const block = out.content[0];
  assert.ok(block?.type === 'text');
  assert.ok(block.text.length <= options.maxResultChars, String(block.text.length));
  assert.equal(out.isError, true);
  assert.ok(!('nextTool' in (JSON.parse(block.text) as object)));

  for (const result of [
    { content: [text(JSON.stringify(bad))] }, // not an error
    { content: [text(JSON.stringify(bad))], structuredContent: bad, isError: true },
    { content: [text('plain text')], isError: true },
    { content: [text('null')], isError: true },
    { content: [text('[1]')], isError: true },
    { content: [text('{"error":"x"}')], isError: true },
    { content: [], isError: true },
    { content: [text('{}'), text('{}')], isError: true },
  ]) {
    assert.equal(followableToolResult(result, AVAILABILITY, options), result);
  }
});
