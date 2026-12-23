// Declared output schemas against what the shaper really emits (C03, ARC-14).
//
// Every kind of shaped result is produced by the code that produces it in
// production, at the smallest budget `FB_MAX_RESULT_CHARS` accepts and at a range
// above it, then checked against the JSON Schema `tools/list` would advertise —
// with the SDK's own validator, as a strict client does.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import { createFakeClock, createMemoryJournal } from './core/fakes/index.js';
import { createRedactor, loadSettings } from './core/index.js';
import type { PackageSpec, ToolContext, ToolResult, ToolSpec } from './core/index.js';
import {
  createWriteGate,
  defineTool,
  errorResult,
  errorResultSchema,
  listResultSchema,
  readResultSchema,
  shapeResult,
  taintedSchema,
  WriteGateError,
  writeResultSchema,
  type WriteAction,
} from './mcp/index.js';
import { toMcpTool } from './server/schema.js';
import {
  createCorePackage,
  executeWrite,
  listPaging,
  taintedList,
} from './tools/index.js';
import { connect, makeHarness, parseResult } from './testing/harness/server.js';

/** The floor of `FB_MAX_RESULT_CHARS`, then sizes that hit every other lever. */
const BUDGETS = [500, 560, 640, 800, 1000, 1400, 2000, 4000, 100_000];

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;
const WRITE = { ...READ_ONLY, readOnlyHint: false, destructiveHint: true } as const;

// A 32-hex app secret, a token shape and a paging URL: whatever the redactor and
// the strip do to them must fit the schema too. All made up.
const SCRUBBED = `EAA${'x'.repeat(40)} access_token=abc123`;

function readTool(outputSchema: z.ZodObject, payload: () => unknown): ToolSpec {
  return defineTool({
    name: 'facebook_probe_read',
    description: 'probe',
    inputSchema: z.object({}),
    outputSchema,
    annotations: READ_ONLY,
    handler: (_input, ctx) =>
      Promise.resolve(
        shapeResult(payload(), {
          maxResultChars: ctx.settings.maxResultChars,
          redactor: ctx.redactor,
        }),
      ),
  });
}

function contextAt(maxResultChars: number): ToolContext {
  const clock = createFakeClock(1_760_000_000_000);
  return {
    settings: { maxResultChars },
    redactor: createRedactor(),
    writeGate: createWriteGate({
      clock,
      journal: createMemoryJournal(clock),
      defaultWriteMode: 'plan',
      confirmer: {
        confirm: () => Promise.resolve({ confirmed: true, method: 'operator_token' }),
      },
    }),
  } as unknown as ToolContext;
}

/** Validate as a client would; returns the structured content. */
function conforms(spec: ToolSpec, result: ToolResult, at: string) {
  const schema = toMcpTool(spec).outputSchema;
  assert.ok(schema, at);
  const structured = result.structuredContent;
  assert.ok(structured, `${at}: a success result needs structuredContent`);
  const verdict = new AjvJsonSchemaValidator().getValidator(schema)(structured);
  assert.ok(
    verdict.valid,
    `${at}: ${verdict.errorMessage ?? ''}\n${JSON.stringify(structured)}`,
  );
  const text = result.content[0]?.text ?? '';
  assert.deepEqual(JSON.parse(text), structured, `${at}: text and structure agree`);
  return structured;
}

const post = z.looseObject({
  id: z.string(),
  message: z.string().optional(),
  tags: z.array(z.string()).optional(),
});
const postRow = (i: number) => ({
  id: `100_${String(i)}`,
  message: i % 7 === 0 ? 'long '.repeat(300) : `post ${String(i)} ${SCRUBBED}`,
  tags: ['a', 'b'],
  paging: { next: 'https://example.test/?access_token=abc' },
});
const rows = Array.from({ length: 40 }, (_, i) => postRow(i));
const paging = (nextCursor?: string) =>
  listPaging(
    { data: [], truncated: nextCursor !== undefined, nextCursor },
    'a tool note',
  );

const LISTS: Record<string, [z.ZodObject, () => unknown]> = {
  'plain list, more pages': [
    listResultSchema({ posts: z.array(post) }),
    () => ({ posts: rows, ...paging('CURSOR') }),
  ],
  'plain list, last page': [
    listResultSchema({ posts: z.array(post) }),
    () => ({ posts: rows, ...paging() }),
  ],
  'empty list': [
    listResultSchema({ posts: z.array(post) }),
    () => ({ posts: [], ...paging() }),
  ],
  'one tainted list': [
    listResultSchema({ comments: taintedSchema(z.array(post)) }),
    () => ({ comments: taintedList('comment', rows), ...paging('CURSOR') }),
  ],
  'one tainted list, last page': [
    listResultSchema({ comments: taintedSchema(z.array(post)) }),
    () => ({ comments: taintedList('comment', rows), ...paging() }),
  ],
};

for (const [kind, [schema, payload]] of Object.entries(LISTS)) {
  test(`ARC-14: a ${kind} fits its schema at every budget`, async () => {
    const spec = readTool(schema, payload);
    const offersMore = 'nextCursor' in (payload() as object);
    for (const budget of BUDGETS) {
      const at = `${kind} @${String(budget)}`;
      const result = await spec.handler({}, contextAt(budget));
      assert.ok((result.content[0]?.text.length ?? 0) <= budget, at);
      const out = conforms(spec, result, at);
      const key = 'posts' in (payload() as object) ? 'posts' : 'comments';
      const value = out[key] as { content?: unknown[] } | unknown[] | undefined;
      const list = Array.isArray(value) ? value : value?.content;
      if (kind !== 'empty list' && (list?.length ?? 0) < rows.length) {
        assert.equal(out['truncated'], true, `${at}: rows were cut`);
        assert.equal('nextCursor' in out, false, `${at}: no cursor past cut rows`);
        assert.equal(typeof out['_truncation'], 'string', at);
      } else {
        assert.equal('nextCursor' in out, offersMore, at);
      }
      if (value !== undefined && !Array.isArray(value)) {
        assert.match(String((value as { warning?: string }).warning), /UNTRUSTED/, at);
      }
    }
  });
}

test('ARC-14: a single-object read fits its schema, even cut to scalars', async () => {
  const spec = readTool(
    readResultSchema({
      id: z.string(),
      fanCount: z.number(),
      about: taintedSchema(z.string()),
      insights: z.looseObject({ series: z.array(z.number()) }),
    }),
    () => ({
      id: '100',
      fanCount: 7,
      about: {
        __tainted: true,
        source: 'user_profile',
        content: 'x'.repeat(900),
        warning: 'w'.repeat(300),
      },
      insights: { series: Array.from({ length: 500 }, (_, i) => i) },
      ...Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [`f${String(i)}`, 'v'.repeat(60)]),
      ),
    }),
  );
  let sentinel = false;
  for (const budget of BUDGETS) {
    const out = conforms(spec, await spec.handler({}, contextAt(budget)), String(budget));
    sentinel ||= 'dropped' in out;
  }
  assert.ok(sentinel, 'the final guard must be one of the shapes checked');
});

// --- Writes, through the real gate and `executeWrite` ------------------------

const LONG_TOOL = 'facebook_probe_with_a_rather_long_tool_name';

type Variant = Partial<WriteAction> & { readonly second?: Partial<WriteAction> };

function writeTool(variant: Variant): ToolSpec {
  let state = 0;
  return defineTool({
    name: LONG_TOOL,
    description: 'probe',
    inputSchema: z.object({
      apply: z.boolean().optional(),
      plan_id: z.string().optional(),
    }),
    outputSchema: writeResultSchema,
    annotations: WRITE,
    writeTier: 'irreversible',
    handler: (input, ctx) =>
      executeWrite(ctx, {
        tool: LONG_TOOL,
        tier: 'irreversible',
        params: { id: '1' },
        summary: `Delete a post that says ${'blah '.repeat(80)}`,
        warnings: ['w'.repeat(200), 'short', 'x'.repeat(90)],
        resolvedPage: { pageId: '100200300400500' } as NonNullable<
          WriteAction['resolvedPage']
        >,
        ...(input.apply !== undefined ? { apply: input.apply } : {}),
        ...(input.plan_id !== undefined ? { planId: input.plan_id } : {}),
        perform: () =>
          Promise.resolve({
            results: rows.map(({ id }) => ({ id, ok: true })),
            text: SCRUBBED,
          }),
        ...(variant.readState !== undefined
          ? {
              readState: () => {
                state += 1;
                return Promise.resolve({ message: 'm'.repeat(300), version: state });
              },
            }
          : {}),
        ...(variant.classifyResult !== undefined
          ? { classifyResult: variant.classifyResult }
          : {}),
        ...(variant.evidence !== undefined ? { evidence: variant.evidence } : {}),
      }),
  });
}

const WRITES: Record<string, [Variant, string]> = {
  applied: [{}, 'applied'],
  refused: [
    { classifyResult: () => ({ outcome: 'failed', applied: false }) },
    'not_applied',
  ],
  ambiguous: [
    { classifyResult: () => ({ outcome: 'attempted', applied: false }) },
    'not_applied',
  ],
  diverged: [{ readState: () => Promise.resolve() }, 'diverged'],
  'with evidence': [
    { evidence: [{ label: 'Post text', value: 'e'.repeat(300) }] },
    'applied',
  ],
};

for (const [kind, [variant, status]] of Object.entries(WRITES)) {
  test(`ARC-14: a write (${kind}) fits the envelope at every budget, preview and apply`, async () => {
    for (const budget of BUDGETS) {
      const at = `${kind} @${String(budget)}`;
      const spec = writeTool(variant);
      const ctx = contextAt(budget);
      const preview = conforms(spec, await spec.handler({}, ctx), at);
      assert.equal(preview['status'], 'preview', at);
      assert.equal(preview['applied'], false, at);
      // The one field a preview is useless without: it outlives every cut.
      const planId = preview['planId'];
      assert.equal(typeof planId, 'string', at);
      const applied = await spec.handler({ apply: true, plan_id: planId }, ctx);
      const out = conforms(spec, applied, at);
      assert.equal(out['status'], status, at);
      assert.equal(out['applied'], status === 'applied', at);
    }
  });
}

test('the write envelope declares every field a preview or an apply emits', async () => {
  // The schema is open, so validation alone would not notice a new field.
  const declared = new Set(Object.keys(writeResultSchema.shape));
  for (const [variant] of Object.values(WRITES)) {
    const spec = writeTool(variant);
    const ctx = contextAt(100_000);
    const preview = await spec.handler({}, ctx);
    const planId = preview.structuredContent?.['planId'];
    const applied = await spec.handler({ apply: true, plan_id: planId }, ctx);
    for (const result of [preview, applied]) {
      for (const key of Object.keys(result.structuredContent ?? {})) {
        assert.ok(declared.has(key), key);
      }
    }
  }
});

test('evidence in a preview fits the envelope in both of its forms', async () => {
  // Read off the gate: `previewPayload` does not pass the field on yet.
  const { writeGate } = contextAt(500) as unknown as {
    writeGate: ReturnType<typeof createWriteGate>;
  };
  for (const trusted of [undefined, true] as const) {
    const outcome = await writeGate.execute({
      tool: LONG_TOOL,
      tier: 'irreversible',
      params: {},
      summary: 's',
      evidence: [{ label: 'Text', value: 'v', ...(trusted ? { trusted } : {}) }],
      perform: () => Promise.resolve(),
    });
    assert.ok(outcome.kind === 'preview');
    const { evidence } = outcome.preview;
    assert.equal('__tainted' in (evidence ?? {}), trusted === undefined);
    const spec = readTool(writeResultSchema, () => ({
      status: 'preview',
      applied: false,
      tool: LONG_TOOL,
      evidence,
    }));
    conforms(spec, await spec.handler({}, contextAt(2000)), String(trusted));
    conforms(spec, await spec.handler({}, contextAt(500)), String(trusted));
  }
});

// --- Errors ------------------------------------------------------------------

test('an error keeps its code at every budget and carries no structuredContent', async () => {
  const spec = defineTool({
    name: 'facebook_probe_read',
    description: 'probe',
    inputSchema: z.object({}),
    outputSchema: listResultSchema({ posts: z.array(post) }),
    annotations: READ_ONLY,
    handler: (_input, ctx) =>
      Promise.resolve(
        shapeResult(
          errorResult('graph_error', 'e'.repeat(127), {
            userMessage: 'u'.repeat(400),
            userTitle: 't'.repeat(120),
            action: 'a'.repeat(120),
            category: 'permission',
            retryable: false,
            graphCode: 200,
            usage: { call_count: 3 },
            issues: [{ path: 'a.b', problem: 'p'.repeat(200) }],
            didYouMean: ['facebook_get_page'],
          }),
          {
            maxResultChars: ctx.settings.maxResultChars,
            redactor: ctx.redactor,
            isError: true,
          },
        ),
      ),
  });
  for (const budget of BUDGETS) {
    const result = await spec.handler({}, contextAt(budget));
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    const record: unknown = JSON.parse(result.content[0]?.text ?? '');
    assert.equal(errorResultSchema.parse(record).code, 'graph_error', String(budget));
  }
});

// --- Over the wire -----------------------------------------------------------

test('a strict client accepts success, cut success and error from one declared tool', async () => {
  const spec = defineTool({
    name: 'facebook_probe_read',
    description: 'probe',
    inputSchema: z.object({ fail: z.boolean().optional() }),
    outputSchema: listResultSchema({ posts: z.array(post) }),
    annotations: READ_ONLY,
    handler: (input, ctx) => {
      if (input.fail === true) {
        throw new WriteGateError('plan_expired', 'gone', { tool: 't', tier: 'safe' });
      }
      return Promise.resolve(
        shapeResult(
          { posts: rows, ...paging('CURSOR') },
          { maxResultChars: ctx.settings.maxResultChars, redactor: ctx.redactor },
        ),
      );
    },
  });
  const pkg: PackageSpec = {
    name: 'ads',
    title: 'Probe',
    description: 'Probe',
    tools: [spec],
    enabledByDefault: false,
  };
  for (const budget of ['500', '100000']) {
    const { settings } = loadSettings({
      env: { FB_MAX_RESULT_CHARS: budget, FB_TOOL_PACKAGES: 'ads' },
      loadEnvFile: false,
    });
    const { deps } = makeHarness({
      settings,
      packages: [createCorePackage({ serverVersion: '0', sdkVersion: '0' }), pkg],
    });
    const { client, close } = await connect(deps);
    try {
      await client.listTools(); // The client caches the schemas it validates with.
      const ok = (await client.callTool({
        name: spec.name,
        arguments: {},
      })) as CallToolResult;
      assert.equal(ok.structuredContent?.['truncated'], true);
      const failed = (await client.callTool({
        name: spec.name,
        arguments: { fail: true },
      })) as CallToolResult;
      assert.equal(failed.isError, true);
      assert.equal(parseResult(failed)['code'], 'plan_expired');
    } finally {
      await close();
    }
  }
});

test('the cost of a declaration in tools/list stays small', () => {
  const bytes = (outputSchema: z.ZodObject): number =>
    JSON.stringify(toMcpTool(readTool(outputSchema, () => ({}))).outputSchema).length;
  assert.ok(bytes(writeResultSchema) <= 950, String(bytes(writeResultSchema)));
  const list = listResultSchema({ posts: z.array(z.looseObject({ id: z.string() })) });
  assert.ok(bytes(list) <= 480, String(bytes(list)));
});
