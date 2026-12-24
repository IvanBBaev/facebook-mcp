// Tests for the `insights` tool package (task V02): the three read-only tools
// (facebook_get_page_insights / facebook_post_insights / facebook_get_reel_insights),
// the reshape contract they share, aggregate mode, the row cap and its
// truncation note, the metric rename handling, the honesty notes (CC-INS-1..6),
// the /video_insights edge split (G-TOOL-2) and the package invariants.
// Every Graph call is served by `createFakeFbRequest` — the network fence
// guarantees no real fetch escapes. Placeholder tokens only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ZodError } from 'zod';

import {
  createFakeClock,
  createFakeFbRequest,
  createFakePageResolver,
  createFakeRedactor,
  createMemoryJournal,
  fbErr,
  fbOk,
  type FakeFbRequest,
  type FakePageResolver,
} from '../core/fakes/index.js';
import { GraphApiError } from '../core/index.js';
import type {
  JsonRequest,
  Logger,
  Settings,
  ToolContext,
  ToolResult,
  ToolSpec,
} from '../core/index.js';
import { INSIGHTS_MAX_ROWS, INSIGHTS_MAX_WINDOW_DAYS } from '../api/insights.js';
import { createInsightsPackage } from './insights.js';
import { VIDEO_ID_MESSAGE } from './shared.js';

// ---------------------------------------------------------------------------
// Test scaffolding
// ---------------------------------------------------------------------------

const PAGE_ID = '111222333';
const POST_ID = '111222333_999';
/** A Reel is addressed by its bare video ID — deliberately not a post composite. */
const VIDEO_ID = '987654321';
const PAGE_TOKEN = 'EAA-PAGE-TOKEN-0123456789';

/** Fixed "now" for every test — the freshness logic must never read the wall clock. */
const NOW = Date.parse('2026-07-20T12:00:00Z');

/** A recording no-op logger (satisfies the contract without side effects). */
function makeLogger(): Logger {
  return { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
}

function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    profiles: {},
    apiVersion: 'v23.0',
    adsApiVersion: 'v26.0',
    hosts: {
      graph: 'graph.facebook.com',
      graphVideo: 'graph-video.facebook.com',
      rupload: 'rupload.facebook.com',
    },
    requestTimeoutMs: 30_000,
    hostConcurrency: 4,
    writeMode: 'plan',
    maxResultChars: 25_000,
    transport: 'stdio',
    packagesDeny: [],
    packagesReadonly: [],
    journalPath: '/tmp/journal.ndjson',
    logLevel: 'info',
    ...overrides,
  };
}

interface CtxParts {
  readonly fb: FakeFbRequest;
  readonly pages: FakePageResolver;
  readonly ctx: ToolContext;
}

function makeCtx(
  opts: {
    settings?: Settings;
    pages?: FakePageResolver;
    nowMs?: number;
  } = {},
): CtxParts {
  const fb = createFakeFbRequest();
  const pages =
    opts.pages ??
    createFakePageResolver({
      default: { pageId: PAGE_ID, name: 'Default', token: PAGE_TOKEN },
    });
  const clock = createFakeClock(opts.nowMs ?? NOW);
  const settings = opts.settings ?? makeSettings();
  const ctx: ToolContext = {
    settings,
    fbRequest: fb.fn,
    pages,
    logger: makeLogger(),
    // Deliberately seeded with NO secrets: a pass-through redactor is what makes
    // the "the token never reaches the model" assertions meaningful instead of
    // vacuously satisfied by a `[REDACTED]` substitution.
    redactor: createFakeRedactor(),
    clock,
    journal: createMemoryJournal(clock),
  };
  return { fb, pages, ctx };
}

/** Look a tool up in the built package by name (fails loudly if renamed). */
function tool(name: string): ToolSpec {
  const spec = createInsightsPackage().tools.find((t) => t.name === name);
  assert.ok(spec, `expected a tool named ${name}`);
  return spec;
}

/** Parse a text-only ToolResult body as an object. */
function body(result: ToolResult): Record<string, unknown> {
  const text = result.content[0]?.text ?? '';
  return JSON.parse(text) as Record<string, unknown>;
}

function lastJson(fb: FakeFbRequest): JsonRequest {
  const req = fb.lastRequest();
  if (req === undefined || req.protocol !== 'json') {
    throw new Error(`expected a json request, got ${req?.protocol ?? 'none'}`);
  }
  return req;
}

function rowsOf(parsed: Record<string, unknown>): readonly Record<string, unknown>[] {
  const value = parsed.rows;
  assert.ok(Array.isArray(value), 'expected a `rows` array in the payload');
  return value as readonly Record<string, unknown>[];
}

function summariesOf(
  parsed: Record<string, unknown>,
): readonly Record<string, unknown>[] {
  const value = parsed.metrics;
  assert.ok(Array.isArray(value), 'expected a `metrics` array in the payload');
  return value as readonly Record<string, unknown>[];
}

function notesOf(parsed: Record<string, unknown>): readonly string[] {
  const value = parsed.notes;
  assert.ok(Array.isArray(value), 'expected a `notes` array in the payload');
  return value as readonly string[];
}

function noteMatching(
  parsed: Record<string, unknown>,
  pattern: RegExp,
): string | undefined {
  return notesOf(parsed).find((note) => pattern.test(note));
}

/** Assert a handler call rejects, and that its message matches `pattern`. */
async function rejects(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof Error, `expected an Error, got ${String(err)}`);
    assert.match(err.message, pattern);
    return true;
  });
}

// --- Graph fixtures --------------------------------------------------------

function end(date: string): string {
  return `${date}T07:00:00+0000`;
}

/** A Graph insights entry, complete with the boilerplate the reshape must drop. */
function series(
  name: string,
  period: string,
  points: readonly (readonly [string, unknown])[],
): unknown {
  return {
    name,
    period,
    title: `Human title for ${name}`,
    description: 'Long prose Graph repeats for every single metric entry.',
    id: `/${PAGE_ID}/insights/${name}/${period}`,
    values: points.map(([endTime, value]) => ({ value, end_time: endTime })),
  };
}

/**
 * A full insights body. The `paging` block carries a live-looking token exactly
 * as Graph does, so the tests can prove neither the reshape nor the shaper ever
 * lets it reach the model (C3 / CC-PAGE-4).
 */
function insightsBody(...entries: unknown[]): unknown {
  return {
    data: entries,
    paging: {
      next: `https://graph.facebook.com/v23.0/${PAGE_ID}/insights?after=CURSOR&access_token=${PAGE_TOKEN}`,
    },
  };
}

/** Day-by-day points starting at `2026-07-01`, all carrying the same value. */
function days(count: number, value: number): readonly (readonly [string, unknown])[] {
  return Array.from({ length: count }, (_unused, index) => {
    const ms = Date.parse('2026-07-01T00:00:00Z') + index * 86_400_000;
    return [end(new Date(ms).toISOString().slice(0, 10)), value] as const;
  });
}

/** Stub every request with one insights body. */
function serve(fb: FakeFbRequest, ...entries: unknown[]): void {
  fb.on(() => true, fbOk(insightsBody(...entries)));
}

// ---------------------------------------------------------------------------
// Package invariants
// ---------------------------------------------------------------------------

test('createInsightsPackage builds the default-on, read-only package with five tools', () => {
  const pkg = createInsightsPackage();
  assert.equal(pkg.name, 'insights');
  assert.equal(pkg.enabledByDefault, true);
  assert.equal(
    pkg.writeModeDefault,
    undefined,
    'a read-only package needs no write mode',
  );
  assert.deepEqual(
    pkg.tools.map((t) => t.name),
    [
      'facebook_get_page_insights',
      'facebook_post_insights',
      'facebook_get_reel_insights',
      'facebook_get_page_report',
      'facebook_get_posts_insights',
    ],
  );
  for (const t of pkg.tools) {
    // The exact quadruple doc 06 pins for every insights tool: RO/D/I/OW.
    assert.deepEqual(
      t.annotations,
      {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      `${t.name} annotation quadruple`,
    );
    assert.equal(t.writeTier, undefined, `${t.name} must carry no write tier`);
    assert.equal(
      t.outputSchema === undefined,
      t.name === 'facebook_post_insights',
      `${t.name}: every tool but the deprecated one declares its stable view`,
    );
    assert.ok(t.title !== undefined && t.title.length > 0, `${t.name} has a title`);
  }
});

test('the page/post descriptions send Reel metrics to the Reel tool (G-TOOL-2)', () => {
  const byName = new Map(createInsightsPackage().tools.map((t) => [t.name, t]));
  const post = byName.get('facebook_post_insights')?.description ?? '';
  const page = byName.get('facebook_get_page_insights')?.description ?? '';
  assert.match(post, /video_insights/);
  assert.match(post, /Reel metrics are NOT reachable/);
  assert.match(page, /Reel metrics are NOT available/);
  // Naming the edge is not enough: a model that reads "not here" needs to be
  // told where "here" is, or it retries the same tool with the same ID.
  for (const description of [post, page]) {
    assert.match(description, /facebook_get_reel_insights/);
  }
  // The lag caveat is stated up front, not only after an empty answer.
  assert.match(post, /lag minutes to hours/);
});

test('the input schemas are strict and demand at least one metric', async () => {
  const { ctx } = makeCtx();
  await rejects(
    tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'], bogus: 1 },
      ctx,
    ),
    /Unrecognized key/,
  );
  await rejects(
    tool('facebook_get_page_insights').handler({ metrics: [] }, ctx),
    />=1 items/,
  );
  await rejects(tool('facebook_get_page_insights').handler({}, ctx), /metrics/);
  await rejects(
    tool('facebook_post_insights').handler({ metrics: ['post_media_view'] }, ctx),
    /post_id/,
  );
  // `period` is the one closed vocabulary here — an invented value is rejected
  // with the allowed set, while the metric list stays deliberately open.
  await rejects(
    tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'], period: 'daily' },
      ctx,
    ),
    /days_28/,
  );
});

test('the metric list is bounded and max_rows can only shrink the row cap', async () => {
  const { ctx, fb } = makeCtx();
  const many = Array.from({ length: 21 }, (_unused, i) => `page_metric_${String(i)}`);
  await rejects(
    tool('facebook_get_page_insights').handler({ metrics: many }, ctx),
    /<=20 items/,
  );
  await rejects(
    tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'], max_rows: INSIGHTS_MAX_ROWS + 1 },
      ctx,
    ),
    new RegExp(String(INSIGHTS_MAX_ROWS)),
  );
  await rejects(
    tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'], max_rows: 0 },
      ctx,
    ),
    />=1/,
  );
  assert.equal(fb.calls.length, 0, 'a schema rejection never reaches Graph');
});

// ---------------------------------------------------------------------------
// facebook_get_page_insights — the reshape contract
// ---------------------------------------------------------------------------

test('page_insights reads the resolved Page with its token and flattens the series', async () => {
  const pages = createFakePageResolver({
    default: { pageId: PAGE_ID, name: 'Default', token: 'EAA-DEF' },
    pages: { 'brand-a': { pageId: '200', name: 'Brand A', token: 'EAA-BRAND' } },
  });
  const { fb, ctx } = makeCtx({ pages });
  serve(
    fb,
    series('page_media_view', 'day', [
      [end('2026-07-01'), 120],
      [end('2026-07-02'), 90],
    ]),
  );

  const result = await tool('facebook_get_page_insights').handler(
    {
      profile: 'brand-a',
      metrics: ['page_media_view'],
      period: 'day',
      since: '2026-07-01',
      until: '2026-07-02',
    },
    ctx,
  );

  assert.deepEqual(result.structuredContent, body(result), 'text and structure agree');
  assert.deepEqual(pages.resolveCalls, ['brand-a']);
  const req = lastJson(fb);
  assert.equal(req.method, 'GET');
  assert.equal(req.host, 'graph');
  assert.equal(req.path, '/200/insights');
  assert.equal(req.token, 'EAA-BRAND', 'the per-Page token authorizes the read (C1)');
  assert.deepEqual(
    { ...req.params },
    {
      metric: 'page_media_view',
      period: 'day',
      since: '2026-07-01',
      until: '2026-07-02',
    },
  );

  const parsed = body(result);
  assert.equal(parsed.profile, 'brand-a');
  assert.equal(parsed.pageId, '200');
  assert.equal(parsed.mode, 'series');
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.rowsAvailable, 2);
  // The flat row shape: no title, no description, no id, no per-row period.
  assert.deepEqual(rowsOf(parsed), [
    { metric: 'page_media_view', date: '2026-07-01', value: 120 },
    { metric: 'page_media_view', date: '2026-07-02', value: 90 },
  ]);
  assert.deepEqual(Object.keys(rowsOf(parsed)[0] ?? {}), ['metric', 'date', 'value']);
  assert.deepEqual(summariesOf(parsed), [
    {
      metric: 'page_media_view',
      period: 'day',
      points: 2,
      kind: 'flow',
      aggregation: 'sum',
      value: 210,
      firstValue: 120,
      lastValue: 90,
      firstEnd: end('2026-07-01'),
      lastEnd: end('2026-07-02'),
    },
  ]);
  assert.deepEqual(parsed.window, {
    since: '2026-07-01',
    until: '2026-07-02',
    days: 1,
    boundary: '[since, until)',
    until_inclusive: false,
    timezone: 'America/Los_Angeles',
  });
  assert.equal(parsed.contractVersion, 2, 'the v2 summary contract is versioned');
  assert.deepEqual(Object.keys(parsed).slice(0, 3), [
    'profile',
    'pageId',
    'contractVersion',
  ]);
});

test('page_insights with no profile resolves the default Page and echoes profile null', async () => {
  const { fb, ctx, pages } = makeCtx();
  serve(fb, series('page_media_view', 'day', days(2, 1)));

  const parsed = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'] },
      ctx,
    ),
  );
  assert.deepEqual(pages.resolveCalls, [undefined]);
  assert.equal(parsed.profile, null);
  assert.equal(parsed.pageId, PAGE_ID);
  assert.equal(lastJson(fb).path, `/${PAGE_ID}/insights`);
  assert.equal(lastJson(fb).params?.period, 'day', 'a Page defaults to the daily series');
});

test('page_insights flattens a breakdown map into breakdown rows', async () => {
  const { fb, ctx } = makeCtx();
  serve(
    fb,
    series('page_actions_post_reactions_by_type_total', 'day', [
      [end('2026-07-01'), { like: 5, love: 2 }],
    ]),
  );

  const parsed = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['page_actions_post_reactions_by_type_total'] },
      ctx,
    ),
  );
  assert.deepEqual(
    rowsOf(parsed).map((row) => [row.breakdown, row.value]),
    [
      ['like', 5],
      ['love', 2],
    ],
  );
  assert.equal(summariesOf(parsed)[0]?.breakdowns, 2);
  // Breakdown keys may overlap: no scalar is invented from them.
  assert.equal(summariesOf(parsed)[0]?.aggregation, 'none');
  assert.equal(Object.hasOwn(summariesOf(parsed)[0] ?? {}, 'value'), false);
});

test('page_insights never lets the token-bearing paging block reach the model', async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('page_media_view', 'day', days(2, 1)));

  const result = await tool('facebook_get_page_insights').handler(
    { metrics: ['page_media_view'] },
    ctx,
  );
  const text = result.content[0]?.text ?? '';
  assert.equal(text.includes(PAGE_TOKEN), false, 'no raw token in the rendered result');
  assert.equal(text.includes('access_token'), false);
  assert.equal(text.includes('CURSOR'), false, 'the paging block is dropped entirely');
  assert.equal(Object.hasOwn(body(result), 'paging'), false);
});

// ---------------------------------------------------------------------------
// Aggregate mode and the row cap (CC-INS-4)
// ---------------------------------------------------------------------------

test('page_insights aggregate mode returns per-metric values and no rows at all', async () => {
  const { fb, ctx } = makeCtx();
  serve(
    fb,
    series('page_media_view', 'day', days(60, 2)),
    series('page_follows', 'day', days(60, 1)),
  );

  const parsed = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view', 'page_follows'], aggregate: true },
      ctx,
    ),
  );

  assert.equal(parsed.mode, 'aggregate');
  assert.equal(Object.hasOwn(parsed, 'rows'), false, 'the rows key is absent, not empty');
  assert.equal(parsed.rowsAvailable, 120, 'the honest available count is still reported');
  assert.equal(parsed.truncated, false, 'aggregate mode never reports row truncation');
  assert.deepEqual(
    summariesOf(parsed).map((m) => [m.metric, m.points, m.aggregation, m.value]),
    [
      ['page_media_view', 60, 'sum', 120],
      // page_follows is a stock: the latest daily count, not 60 counts summed.
      ['page_follows', 60, 'latest', 1],
    ],
  );
  assert.equal(noteMatching(parsed, /Row cap reached/), undefined);
});

test('page_insights aggregate mode reports a rolling-window value as the latest window, and says so', async () => {
  // `days_28` comes back as one point per day, each already a 28-day window.
  // Summing 30 of them told the model "3000 views" for a Page that had 100 —
  // the headline figure of aggregate mode, which the description sells as
  // "per-metric totals". The value is the newest window and the summary says why.
  const { fb, ctx } = makeCtx();
  serve(fb, series('page_media_view', 'days_28', days(30, 100)));

  const parsed = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'], period: 'days_28', aggregate: true },
      ctx,
    ),
  );

  assert.deepEqual(
    summariesOf(parsed).map((m) => [
      m.metric,
      m.period,
      m.points,
      m.aggregation,
      m.value,
    ]),
    [['page_media_view', 'days_28', 30, 'latest_window', 100]],
  );
  // Matched by wording rather than an imported constant on purpose: reverting
  // the fix must fail this assertion, not the module load.
  const note = summariesOf(parsed)[0]?.aggregationNote;
  assert.equal(typeof note, 'string');
  assert.match(String(note), /days_28 points are rolling windows/);
});

test('page_insights enforces the default row cap and says exactly what was dropped', async () => {
  const { fb, ctx } = makeCtx();
  const available = INSIGHTS_MAX_ROWS + 50;
  serve(fb, series('page_media_view', 'day', days(available, 1)));

  const parsed = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'] },
      ctx,
    ),
  );

  assert.equal(rowsOf(parsed).length, INSIGHTS_MAX_ROWS);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.rowsAvailable, available);
  // The kept prefix is chronological — the first rows, not an arbitrary slice.
  assert.equal(rowsOf(parsed)[0]?.date, '2026-07-01');
  const note = noteMatching(parsed, /Row cap reached/);
  assert.ok(note, 'the truncation note is explicit, never a silently short answer');
  assert.match(
    note,
    new RegExp(
      `kept the first ${String(INSIGHTS_MAX_ROWS)} of ${String(available)} data points and dropped 50`,
    ),
  );
  assert.match(note, /aggregate:true/);
  // The per-metric summary still reports the full, untruncated point count.
  assert.equal(summariesOf(parsed)[0]?.points, available);
});

test('page_insights honours a lowered max_rows and stays untruncated below it', async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('page_media_view', 'day', days(30, 1)));

  const capped = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'], max_rows: 10 },
      ctx,
    ),
  );
  assert.equal(rowsOf(capped).length, 10);
  assert.equal(capped.truncated, true);

  const roomy = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'], max_rows: 30 },
      ctx,
    ),
  );
  assert.equal(rowsOf(roomy).length, 30);
  assert.equal(roomy.truncated, false);
  assert.equal(noteMatching(roomy, /Row cap reached/), undefined);
});

// ---------------------------------------------------------------------------
// Metric rename handling (CC-INS-1) and valid-vs-invalid metrics
// ---------------------------------------------------------------------------

test('page_insights drops a renamed metric and answers with the replacement name', async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('page_media_view', 'day', days(2, 4)));

  const parsed = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['page_impressions', 'page_media_view'] },
      ctx,
    ),
  );

  assert.equal(
    lastJson(fb).params?.metric,
    'page_media_view',
    'the dead name never reaches Graph — it would fail the whole call',
  );
  assert.deepEqual(parsed.queriedMetrics, ['page_media_view']);
  assert.deepEqual(parsed.deprecatedMetrics, [
    {
      metric: 'page_impressions',
      status: 'renamed',
      replacement: 'page_media_view',
      suggestion:
        '"page_impressions" was renamed — use "page_media_view" instead. Removed in the 2025-11 Meta deprecation wave.',
    },
  ]);
  assert.ok(noteMatching(parsed, /Dropped 1 deprecated metric name/));
  assert.equal(rowsOf(parsed).length, 2, 'the live metric is still read');
});

test('page_insights answers a fully deprecated request without any Graph call', async () => {
  const { fb, ctx } = makeCtx();

  const parsed = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['page_impressions', 'page_fans'] },
      ctx,
    ),
  );

  assert.equal(fb.calls.length, 0, 'nothing live to ask for, so nothing is asked');
  assert.deepEqual(parsed.queriedMetrics, []);
  assert.deepEqual(rowsOf(parsed), []);
  assert.equal(parsed.rowsAvailable, 0);
  assert.deepEqual(notesOf(parsed).length, 1);
  assert.match(notesOf(parsed)[0] ?? '', /No live metric name remained/);
  const replacements = (
    parsed.deprecatedMetrics as readonly { replacement?: string }[]
  ).map((verdict) => verdict.replacement);
  assert.deepEqual(replacements, ['page_media_view', 'page_follows']);
});

test('page_insights lower-cases and trims metric names before the table and Graph see them', async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('page_media_view', 'day', days(1, 1)));

  const parsed = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['  PAGE_Impressions ', ' Page_Media_View'] },
      ctx,
    ),
  );

  // Without normalization the rename table would miss and Graph would 400 on
  // both names; with it, one is renamed away and the other is queried cleanly.
  assert.equal(lastJson(fb).params?.metric, 'page_media_view');
  assert.equal(
    (parsed.deprecatedMetrics as readonly { metric?: string }[])[0]?.metric,
    'page_impressions',
  );
  assert.deepEqual(
    parsed.unavailableMetrics,
    [],
    'the echoed name matches what was sent',
  );
});

test('page_insights separates a valid-but-empty metric from a name Graph does not know', async () => {
  const { fb, ctx } = makeCtx();
  serve(
    fb,
    series('page_media_view', 'day', days(2, 7)),
    // Graph accepted this one and answered with no data points at all.
    series('page_daily_follows', 'day', []),
    // `page_views_total` is simply absent from the response.
  );

  const parsed = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view', 'page_daily_follows', 'page_views_total'] },
      ctx,
    ),
  );

  assert.deepEqual(parsed.emptyMetrics, ['page_daily_follows']);
  assert.deepEqual(parsed.unavailableMetrics, ['page_views_total']);
  const emptyNote = noteMatching(parsed, /^Valid but empty/);
  assert.ok(emptyNote, 'the valid-but-no-data case is called out');
  assert.match(emptyNote, /page_daily_follows/);
  const invalidNote = noteMatching(parsed, /^Graph returned no entry/);
  assert.ok(invalidNote, 'the unknown-name case is a different note');
  assert.match(invalidNote, /page_views_total/);
  assert.match(invalidNote, /different from a valid metric with no data/);
});

// ---------------------------------------------------------------------------
// Honesty notes (CC-INS-2, CC-INS-3, CC-INS-6)
// ---------------------------------------------------------------------------

test('page_insights explains an all-empty Page result with the eligibility floor', async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('page_media_view', 'day', []));

  const parsed = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'] },
      ctx,
    ),
  );

  const note = noteMatching(parsed, /eligibility floor/);
  assert.ok(note, 'an empty Page series is explained, not reported as zero engagement');
  assert.match(note, /fewer than 100 likes\/followers/);
  assert.match(note, /read_insights/);
  assert.match(note, /ANALYZE/);
  assert.deepEqual(rowsOf(parsed), [], 'no invented zero rows');
});

test('page_insights states the freshness caveat only while the window can still move', async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('page_media_view', 'day', days(3, 1)));

  const open = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'] },
      ctx,
    ),
  );
  assert.ok(
    noteMatching(open, /not computed yet/),
    'an open-ended window reaches today and may still lag',
  );

  fb.reset();
  fb.on(
    () => true,
    fbOk(
      insightsBody(
        series('page_media_view', 'day', [
          [end('2026-07-01'), 1],
          [end('2026-07-10'), 2],
        ]),
      ),
    ),
  );
  const settled = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'], since: '2026-07-01', until: '2026-07-10' },
      ctx,
    ),
  );
  assert.equal(
    noteMatching(settled, /not computed yet/),
    undefined,
    'a window that ended before today is already settled',
  );
  // The period-boundary note is unconditional: `date` is the END of the bucket.
  assert.ok(noteMatching(settled, /EXCLUSIVE end\s+boundary/));
});

test('page_insights measures a lone `since` against the INJECTED clock, not the wall clock', async () => {
  const { fb, ctx } = makeCtx({ nowMs: NOW });
  serve(fb, series('page_media_view', 'day', days(3, 1)));

  const parsed = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'], since: '2026-07-18' },
      ctx,
    ),
  );
  // [2026-07-18, 2026-07-20) = 2 days, today in Pacific Time being the implicit
  // exclusive until. Any other span means the code consulted Date.now().
  assert.deepEqual(parsed.window, {
    since: '2026-07-18',
    days: 2,
    boundary: '[since, until)',
    until_inclusive: false,
    timezone: 'America/Los_Angeles',
  });
});

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

test('page_insights rejects an over-wide window before issuing any request', async () => {
  const { fb, ctx } = makeCtx();

  await rejects(
    tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'], since: '2026-01-01', until: '2026-07-01' },
      ctx,
    ),
    new RegExp(`Window too wide.*${String(INSIGHTS_MAX_WINDOW_DAYS)} days`, 's'),
  );
  assert.equal(fb.calls.length, 0, 'the ceiling is enforced client-side');
});

test('page_insights refuses a window that starts after tomorrow instead of blaming the Page for its empty series', async () => {
  const { fb, ctx } = makeCtx({ nowMs: NOW });
  // What Graph answers for days that have not happened: accepted, zero points.
  serve(fb, series('page_media_view', 'day', []));

  await assert.rejects(
    tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'], since: '2026-07-25', until: '2026-07-30' },
      ctx,
    ),
    (err: unknown) => {
      assert.ok(
        err instanceof ZodError,
        `expected an argument error, got ${String(err)}`,
      );
      assert.match(err.message, /2026-07-25/);
      assert.match(err.message, /future/);
      assert.match(err.message, /2026-07-20/);
      assert.deepEqual(err.issues[0]?.path, ['since']);
      return true;
    },
  );
  assert.equal(fb.calls.length, 0, 'a window with no past day in it is never sent');

  // The same refusal on the post and Reel edges, which share the window.
  await rejects(
    tool('facebook_post_insights').handler(
      {
        metrics: ['post_clicks'],
        post_id: POST_ID,
        since: '2026-08-01',
        until: '2026-08-02',
      },
      ctx,
    ),
    /future/,
  );
  await rejects(
    tool('facebook_get_reel_insights').handler(
      {
        metrics: ['blue_reels_play_count'],
        video_id: VIDEO_ID,
        since: '2026-08-01',
        until: '2026-08-02',
      },
      ctx,
    ),
    /future/,
  );
  assert.equal(fb.calls.length, 0);
});

test('page_insights still sends a window starting tomorrow (UTC), which is today in a Page timezone ahead of UTC', async () => {
  const { fb, ctx } = makeCtx({ nowMs: NOW });
  serve(fb, series('page_media_view', 'day', days(1, 1)));

  const parsed = body(
    await tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'], since: '2026-07-21', until: '2026-07-22' },
      ctx,
    ),
  );
  assert.equal(fb.calls.length, 1);
  assert.deepEqual(parsed.window, {
    since: '2026-07-21',
    until: '2026-07-22',
    days: 1,
    boundary: '[since, until)',
    until_inclusive: false,
    timezone: 'America/Los_Angeles',
  });
});

test('page_insights surfaces a malformed date as one actionable validation error', async () => {
  const { fb, ctx } = makeCtx();

  await rejects(
    tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'], since: '01/07/2026' },
      ctx,
    ),
    /Invalid `since`.*YYYY-MM-DD/s,
  );
  await rejects(
    tool('facebook_get_page_insights').handler(
      { metrics: ['page_media_view'], since: '2026-07-10', until: '2026-07-01' },
      ctx,
    ),
    /is after/,
  );
  assert.equal(fb.calls.length, 0);
});

test('page_insights propagates an enriched Graph metric rejection', async () => {
  const { fb, ctx } = makeCtx();
  fb.on(
    () => true,
    fbErr(
      new GraphApiError('(#100) metric[0] must be one of the following values', {
        code: 100,
        httpStatus: 400,
      }),
    ),
  );

  await rejects(
    tool('facebook_get_page_insights').handler(
      { metrics: ['page_fans', 'page_vieuws_total'] },
      ctx,
    ),
    /NO metric was read.*one metric at a time.*Known-dead names.*page_follows/s,
  );
  assert.equal(
    lastJson(fb).params?.metric,
    'page_vieuws_total',
    'the dead name was still dropped; Graph objected to the typo',
  );
});

test('page_insights lets a non-metric Graph error through unchanged', async () => {
  const { fb, ctx } = makeCtx();
  fb.on(
    () => true,
    fbErr(
      new GraphApiError('(#190) Error validating access token', {
        code: 190,
        httpStatus: 401,
      }),
    ),
  );

  await rejects(
    tool('facebook_get_page_insights').handler({ metrics: ['page_media_view'] }, ctx),
    /^\(#190\) Error validating access token$/,
  );
});

test('page_insights propagates a page-resolution failure instead of guessing a Page', async () => {
  const { fb, ctx } = makeCtx();

  await rejects(
    tool('facebook_get_page_insights').handler(
      { profile: 'nope', metrics: ['page_media_view'] },
      ctx,
    ),
    /no page configured for profile "nope"/,
  );
  assert.equal(fb.calls.length, 0);
});

// ---------------------------------------------------------------------------
// facebook_post_insights
// ---------------------------------------------------------------------------

test('post_insights reads the post edge with the Page token and defaults to lifetime', async () => {
  const { fb, ctx, pages } = makeCtx();
  serve(fb, series('post_media_view', 'lifetime', [[end('2026-07-19'), 4210]]));

  const parsed = body(
    await tool('facebook_post_insights').handler(
      { post_id: POST_ID, metrics: ['post_media_view'] },
      ctx,
    ),
  );

  assert.deepEqual(pages.resolveCalls, [undefined]);
  const req = lastJson(fb);
  assert.equal(req.path, `/${POST_ID}/insights`);
  assert.equal(req.token, PAGE_TOKEN, 'a post is read with its Page token');
  assert.deepEqual({ ...req.params }, { metric: 'post_media_view', period: 'lifetime' });

  assert.equal(parsed.postId, POST_ID);
  assert.equal(parsed.pageId, PAGE_ID, 'the Page whose token authorized the read');
  assert.equal(parsed.profile, null);
  assert.equal(parsed.period, 'lifetime');
  assert.deepEqual(rowsOf(parsed), [
    { metric: 'post_media_view', date: '2026-07-19', value: 4210 },
  ]);
});

test('post_insights honours an explicit profile and an explicit period', async () => {
  const pages = createFakePageResolver({
    default: { pageId: PAGE_ID, name: 'Default', token: 'EAA-DEF' },
    pages: { 'brand-a': { pageId: '200', name: 'Brand A', token: 'EAA-BRAND' } },
  });
  const { fb, ctx } = makeCtx({ pages });
  serve(fb, series('post_video_views', 'day', [[end('2026-07-19'), 12]]));

  const parsed = body(
    await tool('facebook_post_insights').handler(
      {
        profile: 'brand-a',
        post_id: '200_777',
        metrics: ['post_video_views'],
        period: 'day',
      },
      ctx,
    ),
  );

  assert.deepEqual(pages.resolveCalls, ['brand-a']);
  assert.equal(lastJson(fb).token, 'EAA-BRAND');
  assert.equal(lastJson(fb).path, '/200_777/insights');
  assert.equal(lastJson(fb).params?.period, 'day');
  assert.equal(parsed.pageId, '200');
  assert.equal(parsed.postId, '200_777');
});

test('post_insights refuses a permalink URL as a post ID with an actionable message', async () => {
  const { fb, ctx } = makeCtx();

  await rejects(
    tool('facebook_post_insights').handler(
      {
        post_id: 'https://www.facebook.com/brand/posts/999',
        metrics: ['post_media_view'],
      },
      ctx,
    ),
    /a URL, a permalink or a query string/,
  );
  await rejects(
    tool('facebook_post_insights').handler(
      { post_id: '111 999', metrics: ['post_media_view'] },
      ctx,
    ),
    /a URL, a permalink or a query string/,
  );
  assert.equal(fb.calls.length, 0, 'a malformed ID never reaches Graph');
});

test('post_insights refuses a dot-segment post ID that would escape the API version', async () => {
  const { fb, ctx } = makeCtx();

  // `/v23.0/../insights` normalizes to `/insights` when the client assigns the
  // pathname, so ".." must never survive validation; "." would drop the segment.
  for (const postId of ['..', '.', '...']) {
    await rejects(
      tool('facebook_post_insights').handler(
        { post_id: postId, metrics: ['post_media_view'] },
        ctx,
      ),
      /a URL, a permalink or a query string/,
    );
  }
  assert.equal(fb.calls.length, 0, 'no dot-segment ID reached Graph');
});

test('post_insights refuses a Page username, so the read cannot land on the Page node by its alias', async () => {
  const { fb, ctx } = makeCtx();

  // Graph resolves `/{vanity}/insights` to the PAGE's insights edge: a Page
  // username must not pass as a post ID (the reader tools refuse it the same way).
  for (const postId of [
    'mybrandpage',
    'my.brand.page',
    'my-brand',
    'brand_page',
    '111.999',
  ]) {
    await rejects(
      tool('facebook_post_insights').handler(
        { post_id: postId, metrics: ['post_media_view'] },
        ctx,
      ),
      /not a Page username/,
    );
  }
  assert.equal(fb.calls.length, 0, 'no alias reached Graph');

  serve(fb, series('post_media_view', 'lifetime', [[end('2026-07-19'), 1]]));
  await tool('facebook_post_insights').handler(
    { post_id: '111222333_999', metrics: ['post_media_view'] },
    ctx,
  );
  assert.equal(lastJson(fb).path, '/111222333_999/insights');
});

test('post_insights refuses a bare numeric post ID before any Graph call', async () => {
  const { fb, ctx } = makeCtx();

  // `/{post-id}/insights` only resolves for the composite "{page-id}_{post-id}";
  // a bare number is the un-prefixed half of one, or a video / photo object id,
  // and Graph answers it with a generic "Unsupported get request" that never
  // mentions the shape. The mirror of the Reel tool refusing a composite.
  for (const postId of ['999', VIDEO_ID]) {
    await rejects(
      tool('facebook_post_insights').handler(
        { post_id: postId, metrics: ['post_media_view'] },
        ctx,
      ),
      /composite .*\{page-id\}_\{post-id\}/,
    );
    await rejects(
      tool('facebook_post_insights').handler(
        { post_id: postId, metrics: ['post_media_view'] },
        ctx,
      ),
      /facebook_list_posts/,
    );
    await rejects(
      tool('facebook_post_insights').handler(
        { post_id: postId, metrics: ['post_media_view'] },
        ctx,
      ),
      /facebook_get_reel_insights/,
    );
  }
  assert.equal(fb.calls.length, 0, 'a bare numeric ID never reaches Graph');
});

test('post_insights explains an empty post result as publish lag, or a Reel', async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('post_media_view', 'lifetime', []));

  const parsed = body(
    await tool('facebook_post_insights').handler(
      { post_id: POST_ID, metrics: ['post_media_view'] },
      ctx,
    ),
  );

  const note = noteMatching(parsed, /just-published post/);
  assert.ok(note, 'an empty post series is explained rather than read as zero');
  assert.match(note, /video_insights/, 'Reels are named as living off this edge');
  assert.equal(
    noteMatching(parsed, /eligibility floor/),
    undefined,
    'the Page-only floor note must not leak onto a post',
  );
});

test('post_insights aggregate mode collapses a long daily flow to its sum', async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('post_video_views', 'day', days(40, 3)));

  const parsed = body(
    await tool('facebook_post_insights').handler(
      { post_id: POST_ID, metrics: ['post_video_views'], aggregate: true },
      ctx,
    ),
  );

  assert.equal(parsed.mode, 'aggregate');
  assert.equal(Object.hasOwn(parsed, 'rows'), false);
  assert.deepEqual(
    summariesOf(parsed).map((m) => [m.metric, m.points, m.aggregation, m.value]),
    [['post_video_views', 40, 'sum', 120]],
  );
});

// ---------------------------------------------------------------------------
// facebook_get_reel_insights — the /video_insights edge (G-TOOL-2)
// ---------------------------------------------------------------------------

test('reel_insights reads /video_insights, not /insights', async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('blue_reels_play_count', 'lifetime', [[end('2026-07-19'), 4200]]));

  const parsed = body(
    await tool('facebook_get_reel_insights').handler(
      { video_id: VIDEO_ID, metrics: ['blue_reels_play_count'] },
      ctx,
    ),
  );

  const req = lastJson(fb);
  assert.equal(req.path, `/${VIDEO_ID}/video_insights`);
  assert.equal(req.token, PAGE_TOKEN, 'the resolved Page token authorizes the read');
  assert.equal(parsed.videoId, VIDEO_ID, 'the object is echoed as a video, not a post');
  assert.equal(
    Object.hasOwn(parsed, 'postId'),
    false,
    'a Reel must never be reported under a post key',
  );
  assert.deepEqual(
    summariesOf(parsed).map((m) => [m.metric, m.aggregation, m.value]),
    [['blue_reels_play_count', 'single', 4200]],
  );
});

test('reel_insights defaults to the lifetime period, not a daily series', async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('post_video_view_time', 'lifetime', [[end('2026-07-19'), 9]]));

  await tool('facebook_get_reel_insights').handler(
    { video_id: VIDEO_ID, metrics: ['post_video_view_time'] },
    ctx,
  );

  // `day` on this edge returns nothing at all, so the default is load-bearing.
  assert.equal(lastJson(fb).params?.period, 'lifetime');
});

test('reel_insights rejects a post ID before any Graph call', async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('blue_reels_play_count', 'lifetime', []));

  await rejects(
    tool('facebook_get_reel_insights').handler(
      { video_id: POST_ID, metrics: ['blue_reels_play_count'] },
      ctx,
    ),
    /VIDEO id/,
  );
  assert.equal(fb.calls.length, 0, 'the composite ID never reached Graph');
});

test('reel_insights rejects a post ID with the shared video-id message', () => {
  // The shape and the wording come from `./shared.js`, so this tool and
  // facebook_get_video_status cannot drift back into disagreeing about which
  // ids are acceptable — only the trailing hint is tool-specific.
  const rejected = tool('facebook_get_reel_insights').inputSchema.safeParse({
    video_id: POST_ID,
    metrics: ['blue_reels_play_count'],
  });
  assert.equal(rejected.success, false);
  const message = rejected.success ? '' : (rejected.error.issues[0]?.message ?? '');
  assert.ok(
    message.startsWith(VIDEO_ID_MESSAGE),
    `the shared message was not used: ${message}`,
  );
  assert.match(message, /facebook_create_reel returns it as/);
});

test('reel_insights refuses every ID shape that could escape the path', async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('blue_reels_play_count', 'lifetime', []));

  for (const videoId of ['..', '.', 'me/videos', '123?fields=id', 'v123', '12 34']) {
    await rejects(
      tool('facebook_get_reel_insights').handler(
        { video_id: videoId, metrics: ['blue_reels_play_count'] },
        ctx,
      ),
      /VIDEO id/,
    );
  }
  assert.equal(fb.calls.length, 0, 'nothing but a bare numeric ID is sent');
});

test('reel_insights explains an empty result by ID, publish state and lag', async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('blue_reels_play_count', 'lifetime', []));

  const parsed = body(
    await tool('facebook_get_reel_insights').handler(
      { video_id: VIDEO_ID, metrics: ['blue_reels_play_count'] },
      ctx,
    ),
  );

  const note = noteMatching(parsed, /VIDEO id/);
  assert.ok(note, 'an empty Reel series is explained rather than read as zero plays');
  assert.match(note, /PUBLISHED/, 'a draft/scheduled Reel is named as a cause');
  assert.match(note, /lag minutes to hours/, 'the insights lag is named as a cause');
  assert.equal(
    noteMatching(parsed, /eligibility floor/),
    undefined,
    'the Page-only follower floor must not leak onto a Reel',
  );
  assert.equal(
    noteMatching(parsed, /just-published post/),
    undefined,
    'the post-only explanation must not leak onto a Reel',
  );
});

test('reel_insights points an unknown metric at the video vocabulary, not the doctor', async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('blue_reels_play_count', 'lifetime', [[end('2026-07-19'), 7]]));

  const parsed = body(
    await tool('facebook_get_reel_insights').handler(
      { video_id: VIDEO_ID, metrics: ['blue_reels_play_count', 'page_media_view'] },
      ctx,
    ),
  );

  assert.deepEqual(parsed.unavailableMetrics, ['page_media_view']);
  const note = noteMatching(parsed, /no entry for/);
  assert.ok(note, 'the unavailable metric is reported');
  assert.match(note, /video_insights vocabulary/);
  assert.doesNotMatch(
    note,
    /run the doctor/,
    "the doctor probes /insights only, so it cannot answer a video metric's validity",
  );
});

test('reel_insights shares the reshape contract: rows, cap and aggregate mode', async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('post_video_view_time', 'lifetime', days(40, 3)));

  const capped = body(
    await tool('facebook_get_reel_insights').handler(
      { video_id: VIDEO_ID, metrics: ['post_video_view_time'], max_rows: 5 },
      ctx,
    ),
  );
  assert.equal(rowsOf(capped).length, 5);
  assert.equal(capped.rowsAvailable, 40);
  assert.equal(capped.truncated, true);

  const totals = body(
    await tool('facebook_get_reel_insights').handler(
      { video_id: VIDEO_ID, metrics: ['post_video_view_time'], aggregate: true },
      ctx,
    ),
  );
  assert.equal(totals.mode, 'aggregate');
  assert.equal(Object.hasOwn(totals, 'rows'), false);
  // Forty `lifetime` points are forty cumulative snapshots of the same
  // counter, so the honest value is the newest one — not 40 × 3 = 120.
  assert.deepEqual(
    summariesOf(totals).map((m) => [m.metric, m.points, m.aggregation, m.value]),
    [['post_video_view_time', 40, 'latest', 3]],
  );
});

test('reel_insights description names the edge, the ID and the metric caveat', () => {
  const description = tool('facebook_get_reel_insights').description;
  assert.match(description, /video_insights/);
  assert.match(description, /VIDEO id/);
  assert.match(description, /facebook_create_reel/);
  // The metric list is a snapshot of Meta's reference, not a validated set —
  // saying otherwise would be the exact overclaim this server avoids.
  assert.match(description, /examples, not a whitelist/);
});

// ---------------------------------------------------------------------------
// Wave 12 — input-shape honesty
// ---------------------------------------------------------------------------

test('metrics refuse a comma-packed entry instead of smuggling several names past the checks', async () => {
  const { fb, ctx } = makeCtx();
  serve(
    fb,
    series('page_media_view', 'day', days(1, 3)),
    series('page_follows', 'day', days(1, 5)),
  );

  // One entry holding two names bypasses the rename table (a dead name reaches
  // Graph and fails the whole call), the 20-name cap and the returned-name
  // check: Graph answers both metrics, but the packed string matches neither
  // entry, so the model would get the rows AND a note calling the name invalid.
  for (const packed of [
    'page_impressions,page_follows',
    'page_media_view, page_follows',
  ]) {
    await rejects(
      tool('facebook_get_page_insights').handler({ metrics: [packed] }, ctx),
      /one metric name per array entry/,
    );
  }
  assert.equal(fb.calls.length, 0, 'a packed metric list never reaches Graph');
});

test("post_insights refuses a post whose Page prefix is not the resolved Page's", async () => {
  const { fb, ctx } = makeCtx();
  serve(fb, series('post_media_view', 'lifetime', [[end('2026-07-19'), 1]]));

  // The resolved Page's token cannot read another Page's post: Graph answers
  // with a generic permission / object error that never says "wrong profile".
  const foreign = '444555666_999';
  for (const pattern of [
    /belongs to Page 444555666/,
    new RegExp(`resolved Page is ${PAGE_ID}`),
    /`profile`/,
  ]) {
    await rejects(
      tool('facebook_post_insights').handler(
        { post_id: foreign, metrics: ['post_media_view'] },
        ctx,
      ),
      pattern,
    );
  }
  assert.equal(fb.calls.length, 0, 'the foreign post never reached Graph');
});

test('reel_insights names facebook_list_reels as the source of an existing Reel id', () => {
  const rejected = tool('facebook_get_reel_insights').inputSchema.safeParse({
    video_id: POST_ID,
    metrics: ['blue_reels_play_count'],
  });
  assert.equal(rejected.success, false);
  const message = rejected.success ? '' : (rejected.error.issues[0]?.message ?? '');
  assert.match(message, /facebook_list_reels/);
  assert.match(tool('facebook_get_reel_insights').description, /facebook_list_reels/);
});

test('post_insights re-reads the rest when Graph rejects one metric by position', async () => {
  const { fb, ctx } = makeCtx();
  fb.on(
    (req) =>
      req.protocol === 'json' && req.params?.metric === 'post_clicks,page_media_view',
    fbErr(
      new GraphApiError('(#100) metric[1] must be one of the following values: a', {
        code: 100,
        httpStatus: 400,
      }),
    ),
  );
  fb.on(
    (req) => req.protocol === 'json' && req.params?.metric === 'post_clicks',
    fbOk(insightsBody(series('post_clicks', 'lifetime', [[end('2026-07-10'), 12]]))),
  );

  const parsed = body(
    await tool('facebook_post_insights').handler(
      { metrics: ['post_clicks', 'page_media_view'], post_id: POST_ID },
      ctx,
    ),
  );
  assert.deepEqual(
    rowsOf(parsed).map((row) => [row.metric, row.value]),
    [['post_clicks', 12]],
  );
  const rejected = parsed.rejectedMetrics as readonly Record<string, unknown>[];
  assert.equal(rejected[0]?.metric, 'page_media_view');
  assert.match(
    String(rejected[0]?.reason),
    /Page-level metric.*facebook_get_page_insights/,
  );
});

// ---------------------------------------------------------------------------
// File export (v2 insights F5)
// ---------------------------------------------------------------------------

async function withExportDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fbmcp-insights-export-')));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function exportOf(parsed: Record<string, unknown>): Record<string, unknown> {
  const value = parsed.export;
  assert.ok(value !== null && typeof value === 'object', 'expected an `export` receipt');
  return value as Record<string, unknown>;
}

test('page_insights output:csv writes every row past the cap and answers with summaries only', async () => {
  await withExportDir(async (dir) => {
    const { fb, ctx } = makeCtx({ settings: makeSettings({ exportDir: dir }) });
    const available = INSIGHTS_MAX_ROWS + 50;
    serve(fb, series('page_media_view', 'day', days(available, 3)));

    const parsed = body(
      await tool('facebook_get_page_insights').handler(
        {
          metrics: ['page_media_view'],
          since: '2026-07-01',
          until: '2026-07-20',
          max_rows: 5,
          output: { format: 'csv' },
        },
        ctx,
      ),
    );

    assert.equal(Object.hasOwn(parsed, 'rows'), false, 'no rows inline');
    assert.equal(Object.hasOwn(parsed, 'exportRows'), false);
    assert.equal(parsed.mode, 'aggregate');
    assert.equal(parsed.truncated, false);
    assert.equal(summariesOf(parsed)[0]?.points, available);
    const receipt = exportOf(parsed);
    assert.equal(receipt.format, 'csv');
    assert.equal(receipt.rows, available, 'the file ignores max_rows and the cap');
    assert.equal(
      receipt.path,
      join(dir, 'page-111222333-2026-07-01-2026-07-20-20260720T120000Z.csv'),
    );
    const csv = await readFile(receipt.path, 'utf8');
    const lines = csv.split('\r\n');
    assert.equal(lines[0], 'metric,date,end_time,breakdown,value');
    assert.equal(lines[1], 'page_media_view,2026-07-01,2026-07-01T07:00:00+0000,,3');
    assert.equal(lines.length, available + 2, 'header + rows + trailing CRLF');
    assert.equal(receipt.bytes, Buffer.byteLength(csv));
    if (process.platform !== 'win32') {
      assert.equal((await stat(receipt.path)).mode & 0o777, 0o600);
    }
  });
});

test('post_insights output:json writes the summaries and rows, and never overwrites', async () => {
  await withExportDir(async (dir) => {
    const { fb, ctx } = makeCtx({ settings: makeSettings({ exportDir: dir }) });
    serve(
      fb,
      series('post_reactions_by_type_total', 'lifetime', [
        [end('2026-07-01'), { '=cmd': 1, like: 4 }],
      ]),
    );
    const input = {
      metrics: ['post_reactions_by_type_total'],
      post_id: POST_ID,
      output: { format: 'json', file_name: 'reactions' },
    };

    const first = exportOf(
      body(await tool('facebook_post_insights').handler(input, ctx)),
    );
    const second = exportOf(
      body(await tool('facebook_post_insights').handler(input, ctx)),
    );
    assert.equal(first.path, join(dir, 'reactions.json'));
    assert.equal(second.path, join(dir, 'reactions-1.json'));

    const file = JSON.parse(await readFile(first.path, 'utf8')) as Record<
      string,
      unknown
    >;
    assert.equal(file.scope, 'post');
    assert.equal(file.postId, POST_ID);
    assert.equal(file.pageId, PAGE_ID);
    assert.ok(Array.isArray(file.metrics));
    assert.deepEqual(
      (file.rows as Record<string, unknown>[]).map((row) => [row.breakdown, row.value]),
      [
        ['=cmd', 1],
        ['like', 4],
      ],
    );
  });
});

test('page_insights output:csv guards a formula-looking breakdown key', async () => {
  await withExportDir(async (dir) => {
    const { fb, ctx } = makeCtx({ settings: makeSettings({ exportDir: dir }) });
    serve(
      fb,
      series('page_actions_post_reactions_by_type_total', 'day', [
        [end('2026-07-01'), { '=HYPERLINK("x")': 2 }],
      ]),
    );
    const receipt = exportOf(
      body(
        await tool('facebook_get_page_insights').handler(
          {
            metrics: ['page_actions_post_reactions_by_type_total'],
            output: { format: 'csv' },
          },
          ctx,
        ),
      ),
    );
    const csv = await readFile(receipt.path as string, 'utf8');
    assert.match(csv, /,"'=HYPERLINK\(""x""\)",2\r\n$/);
  });
});

test('the output file_name refuses a path before any request', async () => {
  const { fb, ctx } = makeCtx();
  for (const fileName of ['../escape', '.env', 'a/b']) {
    await rejects(
      tool('facebook_get_reel_insights').handler(
        {
          metrics: ['blue_reels_play_count'],
          video_id: VIDEO_ID,
          output: { format: 'csv', file_name: fileName },
        },
        ctx,
      ),
      /file_name/,
    );
  }
  assert.equal(fb.calls.length, 0);
});

// ---------------------------------------------------------------------------
// L2.insights: stable view, renames, argument errors, declared schemas
// ---------------------------------------------------------------------------

test('every per-object tool puts the stable view beside the Graph-named metrics', async () => {
  const cases = [
    ['facebook_get_page_insights', {}, 'page', 'page_media_view', 'views'],
    ['facebook_post_insights', { post_id: POST_ID }, 'post', 'post_clicks', 'clicks'],
    [
      'facebook_get_reel_insights',
      { video_id: VIDEO_ID },
      'reel',
      'blue_reels_play_count',
      'plays',
    ],
  ] as const;
  for (const [name, id, level, metric, key] of cases) {
    for (const aggregate of [false, true]) {
      const { fb, ctx } = makeCtx();
      serve(fb, series(metric, 'lifetime', [[end('2026-07-19'), 7]]));
      const parsed = body(
        await tool(name).handler({ ...id, metrics: [metric, 'x_new'], aggregate }, ctx),
      );
      assert.deepEqual(parsed.stable, {
        schema_version: 1,
        level,
        entries: [
          {
            key,
            source_metric: metric,
            unverified: true,
            value: 7,
            status: 'ok',
            period: 'lifetime',
          },
        ],
        unmapped: ['x_new'],
      });
      assert.equal(summariesOf(parsed)[0]?.value, 7, 'the raw summary is untouched');
    }
  }
});

test('an exporting call keeps the stable view inline', async () => {
  await withExportDir(async (dir) => {
    const { fb, ctx } = makeCtx({ settings: makeSettings({ exportDir: dir }) });
    serve(fb, series('page_media_view', 'day', days(2, 3)));
    const parsed = body(
      await tool('facebook_get_page_insights').handler(
        { metrics: ['page_media_view'], output: { format: 'csv' } },
        ctx,
      ),
    );
    const stable = parsed.stable as { entries: { key: string; value: number }[] };
    assert.deepEqual(
      stable.entries.map((e) => [e.key, e.value]),
      [['views', 6]],
    );
  });
});

test('the V3-D5 renames keep the old names as aliases; post_insights is no alias (V3-D23)', () => {
  assert.deepEqual(tool('facebook_get_page_insights').aliases, [
    'facebook_page_insights',
  ]);
  assert.deepEqual(tool('facebook_get_reel_insights').aliases, [
    'facebook_reel_insights',
  ]);
  const post = tool('facebook_post_insights');
  assert.equal(post.aliases, undefined);
  assert.match(post.description, /^Deprecated.*facebook_get_posts_insights/);
});

test('an argument this server refuses is an argument error, not a Graph error', async () => {
  const cases = [
    ['facebook_get_page_insights', { since: '2026-02-30' }, 'since'],
    ['facebook_get_page_insights', { since: '2027-07-01', until: '2027-07-02' }, 'since'],
    ['facebook_get_page_insights', { since: '2026-07-02', until: '2026-07-02' }, 'until'],
    ['facebook_post_insights', { post_id: '444_1' }, 'post_id'],
  ] as const;
  for (const [name, args, argument] of cases) {
    const { fb, ctx } = makeCtx();
    await assert.rejects(
      tool(name).handler({ metrics: ['m'], ...args }, ctx),
      (err: unknown) => {
        assert.ok(err instanceof ZodError, String(err));
        assert.deepEqual(err.issues[0]?.path, [argument]);
        return true;
      },
    );
    assert.equal(fb.calls.length, 0);
  }
});

test('the page and Reel results fit their declared schema at every size budget', async () => {
  for (const maxResultChars of [500, 800, 1500, 4000, 25_000]) {
    for (const [name, id] of [
      ['facebook_get_page_insights', {}],
      ['facebook_get_reel_insights', { video_id: VIDEO_ID }],
    ] as const) {
      const { fb, ctx } = makeCtx({ settings: makeSettings({ maxResultChars }) });
      serve(
        fb,
        series('page_media_view', 'day', days(60, 3)),
        series('post_video_view_time', 'day', days(60, 3)),
      );
      const spec = tool(name);
      const result = await spec.handler(
        { ...id, metrics: ['page_media_view', 'page_fans', 'post_video_view_time'] },
        ctx,
      );
      const verdict = spec.outputSchema?.safeParse(result.structuredContent);
      assert.ok(verdict?.success, `${name} @${String(maxResultChars)}`);
    }
  }
});
