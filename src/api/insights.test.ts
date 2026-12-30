// Tests for the insights api module (task V02): the reshape contract, aggregate
// mode, the row cap, window validation and the metric rename/deprecation table.
// Every Graph call goes through the injected fake — no network, ever.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeFbRequest, fbOk, fbErr } from '../core/fakes/index.js';
import { GraphApiError } from '../core/index.js';
import type { FbRequest, ParamValue } from '../core/index.js';

import {
  INSIGHTS_MAX_ROWS,
  INSIGHTS_MAX_WINDOW_DAYS,
  INSIGHTS_TOKEN_EMPTY_HINT,
  PAGE_ELIGIBILITY_NOTE,
  PAGE_TIMEZONE_NOTE,
  PERIOD_BOUNDARY_NOTE,
  POST_EMPTY_NOTE,
  REEL_EMPTY_NOTE,
  FRESHNESS_NOTE,
  capRows,
  checkWindow,
  classifyMetric,
  classifyMetrics,
  deriveFollowerReconciliation,
  fetchInsights,
  flowSum,
  insightsTimezone,
  previousWindow,
  reshapeInsights,
  type InsightsRequest,
} from './insights.js';

// ---------------------------------------------------------------------------
// Fixtures & helpers
// ---------------------------------------------------------------------------

const NOW = Date.parse('2026-07-20T12:00:00Z');
const PAGE_ID = '111222333';
const POST_ID = '111222333_999';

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
    description: 'Long prose that Graph repeats for every single metric entry.',
    id: `/${PAGE_ID}/insights/${name}/${period}`,
    values: points.map(([endTime, value]) => ({ value, end_time: endTime })),
  };
}

/** A full insights body, including the paging block the reshape ignores. */
function insightsBody(...entries: unknown[]): unknown {
  return {
    data: entries,
    paging: { previous: 'https://x/prev', next: 'https://x/next' },
  };
}

function end(date: string): string {
  return `${date}T07:00:00+0000`;
}

/** Day-by-day points starting at `2026-07-01`, all carrying the same value. */
function days(count: number, value: number): readonly (readonly [string, unknown])[] {
  return Array.from({ length: count }, (_unused, index) => {
    const ms = Date.parse('2026-07-01T00:00:00Z') + index * 86_400_000;
    return [end(new Date(ms).toISOString().slice(0, 10)), value] as const;
  });
}

function paramsOf(call: FbRequest | undefined): Record<string, ParamValue> {
  assert.ok(call, 'expected a captured request');
  assert.equal(call.protocol, 'json');
  return call.protocol === 'json' ? { ...call.params } : {};
}

function pageRequest(overrides: Partial<InsightsRequest> = {}): InsightsRequest {
  return {
    scope: 'page',
    objectId: PAGE_ID,
    metrics: ['page_media_view'],
    nowMs: NOW,
    ...overrides,
  };
}

/** Capture a synchronously thrown GraphApiError so its fields can be asserted. */
function throwsGraph(fn: () => unknown): GraphApiError {
  try {
    fn();
  } catch (err) {
    assert.ok(
      err instanceof GraphApiError,
      `expected a GraphApiError, got ${String(err)}`,
    );
    return err;
  }
  assert.fail('expected the call to throw');
}

/** Capture a rejected GraphApiError so its fields can be asserted. */
async function rejectsGraph(promise: Promise<unknown>): Promise<GraphApiError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(
      err instanceof GraphApiError,
      `expected a GraphApiError, got ${String(err)}`,
    );
    return err;
  }
  assert.fail('expected the call to reject');
}

// ---------------------------------------------------------------------------
// 1. reshapeInsights — the flat row shape
// ---------------------------------------------------------------------------

test('reshapeInsights flattens values into compact rows and drops Graph boilerplate', () => {
  const out = reshapeInsights(
    insightsBody(
      series('page_media_view', 'day', [
        [end('2026-07-01'), 120],
        [end('2026-07-02'), 90],
      ]),
    ),
  );

  assert.deepEqual(out.rows, [
    { metric: 'page_media_view', date: '2026-07-01', value: 120 },
    { metric: 'page_media_view', date: '2026-07-02', value: 90 },
  ]);
  // No title / description / id / end_time / period survives onto a row.
  assert.deepEqual(Object.keys(out.rows[0] ?? {}), ['metric', 'date', 'value']);
});

test('reshapeInsights carries period, kind, aggregation and exact boundaries once per metric', () => {
  const out = reshapeInsights(
    insightsBody(
      series('page_media_view', 'day', [
        [end('2026-07-01'), 120],
        [end('2026-07-02'), 90],
      ]),
      series('page_follows', 'week', [[end('2026-07-07'), 4]]),
    ),
  );

  assert.deepEqual(out.metrics, [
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
    {
      metric: 'page_follows',
      period: 'week',
      points: 1,
      kind: 'gauge',
      aggregation: 'single',
      value: 4,
      firstValue: 4,
      lastValue: 4,
      firstEnd: end('2026-07-07'),
      lastEnd: end('2026-07-07'),
    },
  ]);
});

test('reshapeInsights never sums overlapping windows: a rolling window or a cumulative period is the latest point', () => {
  // Graph answers `week`, `days_28` and `lifetime` with ONE POINT PER DAY, each
  // point already covering a 7-day / 28-day / all-time window that overlaps the
  // previous one. Adding 30 such points counts every view up to 28 times: a
  // Page with a steady 100 views per 28 days read "total: 3000", and that was
  // the headline number in aggregate mode. A breakdown map gets no scalar at
  // all: its keys are not assumed additive.
  const out = reshapeInsights(
    insightsBody(
      series('page_media_view', 'days_28', days(30, 100)),
      series('page_follows', 'week', [
        [end('2026-07-01'), 5],
        [end('2026-07-02'), 6],
        [end('2026-07-03'), 7],
      ]),
      series('page_fans_country', 'lifetime', [
        [end('2026-07-01'), { BG: 40, DE: 10 }],
        [end('2026-07-02'), { BG: 41, DE: 10 }],
      ]),
      // Calendar months are disjoint, so their sum is a real total.
      series('page_media_view', 'month', [
        [end('2026-06-30'), 300],
        [end('2026-07-31'), 200],
      ]),
    ),
  );

  assert.deepEqual(
    out.metrics.map((m) => [
      m.metric,
      m.period,
      m.points,
      m.kind,
      m.aggregation,
      m.value,
    ]),
    [
      ['page_media_view', 'days_28', 30, 'flow', 'latest_window', 100],
      ['page_follows', 'week', 3, 'gauge', 'latest', 7],
      ['page_fans_country', 'lifetime', 4, 'unknown', 'none', undefined],
      ['page_media_view', 'month', 2, 'flow', 'sum', 500],
    ],
  );
  assert.equal(out.metrics[1]?.change, 2, 'a gauge reports its change over the window');
  assert.match(out.metrics[0]?.aggregationNote ?? '', /rolling windows and overlap/);
});

test('a rolling-window value takes the newest date, whatever order Graph sent the points in', () => {
  // Regression coverage: Graph documents oldest-first, but "latest" must mean
  // the newest END, not the last array element — a reversed body would
  // otherwise quietly hand the model the oldest window as the current total.
  const out = reshapeInsights(
    insightsBody(
      series('page_media_view', 'week', [
        [end('2026-07-03'), 30],
        [end('2026-07-01'), 10],
        [end('2026-07-02'), 20],
      ]),
    ),
  );
  assert.equal(out.metrics[0]?.value, 30);
  assert.equal(out.metrics[0]?.aggregation, 'latest_window');
  assert.equal(out.metrics[0]?.firstValue, 10);
  assert.equal(out.metrics[0]?.lastValue, 30);
});

test('stock and rolling values follow exact boundaries even on the same written day', () => {
  const earlier = '2026-07-02T00:00:00+1200';
  const later = '2026-07-02T05:00:00-0700';
  const out = reshapeInsights(
    insightsBody(
      series('page_follows', 'day', [
        [later, 884],
        [earlier, 881],
      ]),
      series('page_media_view', 'week', [
        [later, 65],
        [earlier, 46],
      ]),
    ),
  );
  const [stock, rolling] = out.metrics;
  assert.equal(stock?.firstEnd, earlier);
  assert.equal(stock?.lastEnd, later);
  assert.equal(stock?.firstValue, 881);
  assert.equal(stock?.lastValue, 884);
  assert.equal(deriveFollowerReconciliation(out.metrics)?.stockChange, 3);
  assert.equal(rolling?.aggregation, 'latest_window');
  assert.equal(rolling?.value, 65);
  // The compact rows retain Graph's order and the original calendar labels.
  assert.deepEqual(
    out.rows.map((row) => [row.date, row.value]),
    [884, 881, 65, 46].map((value) => ['2026-07-02', value]),
  );
});

test('lifetime values order by instant across offsets and retain ties in input order', () => {
  const out = reshapeInsights(
    insightsBody(
      series('post_clicks', 'lifetime', [
        ['2026-07-01T22:00:00-0700', 13],
        ['2026-07-02T06:00:00+0200', 9],
        ['2026-07-02T05:00:00Z', 14],
      ]),
      {
        name: 'post_media_view',
        period: 'lifetime',
        values: [{ value: 3 }, { value: 5 }],
      },
    ),
  );
  assert.equal(out.metrics[0]?.firstValue, 9);
  assert.equal(out.metrics[0]?.lastValue, 14);
  assert.equal(out.metrics[0]?.value, 14);
  assert.equal(out.metrics[1]?.firstValue, 3);
  assert.equal(out.metrics[1]?.lastValue, 5);
});

test('a stock metric takes the latest count in a daily series, never the sum of snapshots', () => {
  // Regression coverage (PR #41, live Graph v25): page_follows with period=day
  // is the follower COUNT at the end of each day. Summing seven of them turned
  // an 881 → 882 week into "6166".
  const out = reshapeInsights(
    insightsBody(
      series('page_follows', 'day', [
        [end('2026-07-01'), 881],
        [end('2026-07-02'), 880],
        [end('2026-07-03'), 882],
      ]),
      series('page_daily_follows', 'day', [
        [end('2026-07-01'), 0],
        [end('2026-07-02'), 0],
        [end('2026-07-03'), 2],
      ]),
    ),
  );
  const stock = out.metrics.find((m) => m.metric === 'page_follows');
  assert.equal(stock?.kind, 'gauge');
  assert.equal(stock?.aggregation, 'latest');
  assert.equal(stock?.value, 882);
  assert.equal(stock?.change, 1);
  assert.match(stock?.aggregationNote ?? '', /Gauge\/snapshot/);
  const flow = out.metrics.find((m) => m.metric === 'page_daily_follows');
  assert.equal(flow?.aggregation, 'sum');
  assert.equal(flow?.value, 2, 'a daily flow is still a sum');
  assert.equal(flow?.aggregationNote, undefined);
});

test('reshapeInsights flattens breakdown maps into breakdown paths', () => {
  const out = reshapeInsights(
    insightsBody(
      series('post_activity_by_action_type', 'lifetime', [
        [end('2026-07-01'), { like: 5, love: 2, share: 1 }],
      ]),
    ),
  );

  assert.deepEqual(out.rows, [
    {
      metric: 'post_activity_by_action_type',
      date: '2026-07-01',
      breakdown: 'like',
      value: 5,
    },
    {
      metric: 'post_activity_by_action_type',
      date: '2026-07-01',
      breakdown: 'love',
      value: 2,
    },
    {
      metric: 'post_activity_by_action_type',
      date: '2026-07-01',
      breakdown: 'share',
      value: 1,
    },
  ]);
  assert.equal(out.metrics[0]?.breakdowns, 3);
  assert.equal(out.metrics[0]?.points, 3);
  // Breakdown keys may overlap, so no scalar is invented from them.
  assert.equal(out.metrics[0]?.aggregation, 'none');
  assert.equal(Object.hasOwn(out.metrics[0] ?? {}, 'value'), false);
  assert.match(out.metrics[0]?.aggregationNote ?? '', /breakdown map/);
  assert.match(out.metrics[0]?.aggregationNote ?? '', /aggregate:false/);
});

test('reshapeInsights joins nested breakdown keys and guards excessive depth', () => {
  const out = reshapeInsights(
    insightsBody(
      series('page_media_view_by_x', 'day', [
        [end('2026-07-01'), { mobile: { feed: 7 }, deep: { a: { b: { c: 1 } } } }],
      ]),
    ),
  );

  const paths = out.rows.map((row) => row.breakdown);
  assert.ok(paths.includes('mobile/feed'), 'nested keys are joined with a slash');
  assert.ok(
    paths.includes('deep/a/b'),
    'flattening stops at the depth guard instead of exploding',
  );
  assert.equal(
    out.rows.find((row) => row.breakdown === 'deep/a/b')?.value,
    '[nested breakdown omitted]',
  );
  assert.equal(out.metrics[0]?.value, undefined, 'a breakdown series has no scalar');
  assert.equal(out.metrics[0]?.aggregation, 'none');
  assert.equal(out.metrics[0]?.nonNumeric, true);
});

test('reshapeInsights omits null values instead of zero-filling absent days', () => {
  const out = reshapeInsights(
    insightsBody(
      series('page_media_view', 'day', [
        [end('2026-07-01'), 10],
        [end('2026-07-02'), null],
        [end('2026-07-03'), 0],
      ]),
    ),
  );

  assert.deepEqual(
    out.rows.map((row) => [row.date, row.value]),
    [
      ['2026-07-01', 10],
      ['2026-07-03', 0],
    ],
  );
  // A real zero is data and is kept; the null day is simply absent.
  assert.equal(out.metrics[0]?.points, 2);
  assert.equal(out.metrics[0]?.value, 10);
  assert.equal(out.metrics[0]?.aggregation, 'sum');
  assert.equal(out.metrics[0]?.lastEnd, end('2026-07-03'));
});

test('reshapeInsights keeps non-numeric values as strings and flags them', () => {
  const out = reshapeInsights(
    insightsBody(
      series('page_media_view', 'day', [
        [end('2026-07-01'), 5],
        [end('2026-07-02'), 'n/a'],
      ]),
    ),
  );

  assert.equal(out.rows[1]?.value, 'n/a');
  assert.equal(out.metrics[0]?.nonNumeric, true);
  // A roll-up of only the numeric subset would misstate the range.
  assert.equal(out.metrics[0]?.value, undefined);
  assert.equal(out.metrics[0]?.aggregation, 'none');
  assert.equal(out.metrics[0]?.firstValue, 5);
  assert.match(out.metrics[0]?.aggregationNote ?? '', /non-numeric/);
});

test('reshapeInsights records a metric with no values as an empty series', () => {
  const out = reshapeInsights(insightsBody(series('page_media_view', 'day', [])));

  assert.equal(out.metrics[0]?.value, undefined, 'no points means no invented value');
  assert.equal(out.metrics[0]?.firstEnd, undefined);
  assert.deepEqual(out.rows, []);
  assert.deepEqual(out.metrics, [
    {
      metric: 'page_media_view',
      period: 'day',
      points: 0,
      kind: 'flow',
      aggregation: 'none',
    },
  ]);
});

test('reshapeInsights survives malformed bodies without throwing', () => {
  const junk: unknown[] = [
    undefined,
    null,
    42,
    'nope',
    {},
    { data: 'x' },
    { data: [1, null] },
  ];
  for (const body of junk) {
    const out = reshapeInsights(body);
    assert.deepEqual(out.rows, []);
    assert.deepEqual(out.metrics, []);
  }
  const unnamed = reshapeInsights({ data: [{ period: 'day', values: [] }] });
  assert.deepEqual(unnamed.metrics, [], 'an entry with no name is skipped');
  const noValues = reshapeInsights({ data: [{ name: 'm', values: 'x' }] });
  assert.deepEqual(noValues.metrics, [
    { metric: 'm', period: 'unknown', points: 0, kind: 'unknown', aggregation: 'none' },
  ]);
});

// ---------------------------------------------------------------------------
// 2. capRows — the documented row cap
// ---------------------------------------------------------------------------

test('capRows keeps the first rows and reports how many were dropped', () => {
  const rows = reshapeInsights(insightsBody(series('m', 'day', days(10, 1)))).rows;

  const under = capRows(rows, 10);
  assert.equal(under.truncated, false);
  assert.equal(under.dropped, 0);
  assert.equal(under.rows.length, 10);

  const over = capRows(rows, 4);
  assert.equal(over.truncated, true);
  assert.equal(over.dropped, 6);
  assert.equal(over.rows.length, 4);
  assert.equal(over.rows[0]?.date, '2026-07-01', 'the kept prefix is chronological');
  assert.equal(over.rows[3]?.date, '2026-07-04');
});

test('capRows never emits a zero-row cap for a nonsense limit', () => {
  const rows = reshapeInsights(insightsBody(series('m', 'day', days(3, 1)))).rows;
  assert.equal(capRows(rows, 0).rows.length, 1);
  assert.equal(capRows(rows, Number.NaN).rows.length, 1);
});

// ---------------------------------------------------------------------------
// 3. checkWindow — the 90-day ceiling (CC-INS-5)
// ---------------------------------------------------------------------------

test('checkWindow echoes the window and computes an exclusive [since, until) day span', () => {
  const window = checkWindow({
    scope: 'post',
    since: '2026-07-01',
    until: '2026-07-10',
    nowMs: NOW,
  });
  assert.deepEqual(window, {
    since: '2026-07-01',
    until: '2026-07-10',
    days: 9,
    boundary: '[since, until)',
    until_inclusive: false,
    timezone: 'UTC',
  });
});

test('checkWindow measures a lone since against today and omits days without since', () => {
  assert.equal(checkWindow({ scope: 'post', since: '2026-07-18', nowMs: NOW }).days, 2);
  assert.deepEqual(checkWindow({ scope: 'post', until: '2026-07-10', nowMs: NOW }), {
    until: '2026-07-10',
    boundary: '[since, until)',
    until_inclusive: false,
    timezone: 'UTC',
  });
  assert.deepEqual(checkWindow({ scope: 'post', nowMs: NOW }), {
    boundary: '[since, until)',
    until_inclusive: false,
    timezone: 'UTC',
  });
  // A lone since of today is an open, still-filling window, not an error.
  assert.equal(checkWindow({ scope: 'post', since: '2026-07-20', nowMs: NOW }).days, 0);
});

test('checkWindow rejects a malformed date as a validation error', () => {
  const err = throwsGraph(() =>
    checkWindow({ scope: 'post', since: '01/07/2026', nowMs: NOW }),
  );
  assert.equal(err.code, 100);
  assert.equal(err.httpStatus, 400);
  assert.equal(err.action?.category, 'validation');
  assert.match(err.message, /YYYY-MM-DD/);
  throwsGraph(() => checkWindow({ scope: 'post', until: '2026-13-45', nowMs: NOW }));
});

test('checkWindow rejects a calendar date that does not exist instead of rolling it over', () => {
  // V8 parses "2026-02-29T00:00:00Z" as March 1st (and "04-31" as May 1st), so a
  // NaN check alone lets an impossible day through: the caller is then told the
  // window starts on a date that does not exist while Graph reads from the next
  // one. A real leap day stays legal.
  for (const [since, until] of [
    ['2026-02-29', '2026-03-10'],
    ['2026-02-30', '2026-03-10'],
    ['2026-04-31', '2026-05-10'],
    ['2026-06-00', '2026-06-10'],
  ] as const) {
    const err = throwsGraph(() =>
      checkWindow({ scope: 'post', since, until, nowMs: NOW }),
    );
    assert.equal(err.action?.category, 'validation', since);
    assert.match(err.message, /not a real date/, since);
  }
  const err = throwsGraph(() =>
    checkWindow({ scope: 'post', since: '2026-02-01', until: '2026-02-29', nowMs: NOW }),
  );
  assert.match(err.message, /`until`.*not a real date/);
  assert.deepEqual(
    checkWindow({ scope: 'post', since: '2024-02-29', until: '2024-03-01', nowMs: NOW }),
    {
      since: '2024-02-29',
      until: '2024-03-01',
      days: 1,
      boundary: '[since, until)',
      until_inclusive: false,
      timezone: 'UTC',
    },
  );
});

test('fetchInsights refuses an impossible since date before touching the network', async () => {
  const fake = createFakeFbRequest();
  const err = await rejectsGraph(
    fetchInsights(fake.fn, pageRequest({ since: '2026-02-29', until: '2026-03-10' })),
  );
  assert.match(err.message, /not a real date/);
  assert.equal(fake.calls.length, 0);
});

test('checkWindow rejects a reversed window', () => {
  const err = throwsGraph(() =>
    checkWindow({ scope: 'post', since: '2026-07-10', until: '2026-07-01', nowMs: NOW }),
  );
  assert.match(err.message, /is after/);
  assert.equal(err.action?.category, 'validation');
});

test('checkWindow enforces the documented day ceiling with actionable text', () => {
  const err = throwsGraph(() =>
    checkWindow({ scope: 'post', since: '2026-01-01', until: '2026-07-01', nowMs: NOW }),
  );
  assert.match(err.message, /Window too wide/);
  assert.match(err.message, new RegExp(String(INSIGHTS_MAX_WINDOW_DAYS)));
  assert.match(err.message, /slices/);
  assert.equal(err.action?.category, 'validation');

  // Exactly at the ceiling is fine; one day more is not.
  const edge = checkWindow({
    scope: 'post',
    since: '2026-07-01',
    until: '2026-07-04',
    nowMs: NOW,
    maxDays: 3,
  });
  assert.equal(edge.days, 3);
  const wide = throwsGraph(() =>
    checkWindow({
      scope: 'post',
      since: '2026-07-01',
      until: '2026-07-05',
      nowMs: NOW,
      maxDays: 3,
    }),
  );
  assert.match(wide.message, /a boundary span of 4 days/);
});

test("checkWindow names the ceiling as this server's, not a false Graph maximum", () => {
  const err = throwsGraph(() =>
    checkWindow({ scope: 'post', since: '2026-01-01', until: '2026-07-01', nowMs: NOW }),
  );
  assert.doesNotMatch(err.message, /Graph serves at most/, 'Graph allows up to 93 days');
  assert.match(err.message, /this server reads at most 90 days/);
});

test('checkWindow does not blame an `until` the caller never passed', () => {
  const today = new Date(NOW).toISOString().slice(0, 10);
  const err = throwsGraph(() =>
    checkWindow({ scope: 'post', since: '2099-01-01', nowMs: NOW }),
  );
  assert.doesNotMatch(err.message, /is after `until`/);
  assert.match(
    err.message,
    new RegExp(`is after today \\(${today}, the default \`until\`\\)`),
  );
});

// ---------------------------------------------------------------------------
// 4. The metric rename / deprecation table (C6, CC-INS-1)
// ---------------------------------------------------------------------------

test('classifyMetric suggests the replacement for a renamed metric', () => {
  const verdict = classifyMetric('page_impressions');
  assert.equal(verdict.status, 'renamed');
  assert.equal(verdict.replacement, 'page_media_view');
  assert.match(verdict.suggestion ?? '', /renamed/);
  assert.match(verdict.suggestion ?? '', /page_media_view/);
  assert.match(verdict.suggestion ?? '', /2025-11/);

  const fans = classifyMetric('page_fans');
  assert.equal(fans.replacement, 'page_follows');
  // The fans family went in the 2025-11-15 wave (Pages API changelog), not 2024-09.
  assert.match(fans.suggestion ?? '', /2025-11/);
  for (const name of [
    'page_fan_adds',
    'page_fan_adds_unique',
    'page_fan_removes',
    'page_fan_removes_unique',
  ]) {
    assert.match(classifyMetric(name).suggestion ?? '', /2025-11/, name);
  }
});

test('classifyMetric explains a removed metric that has no replacement', () => {
  const verdict = classifyMetric('page_impressions_paid_unique');
  assert.equal(verdict.status, 'removed');
  assert.equal(verdict.replacement, undefined);
  assert.match(verdict.suggestion ?? '', /no drop-in replacement/);
  assert.match(verdict.suggestion ?? '', /2026-06-15/);
  assert.match(
    verdict.suggestion ?? '',
    /page_total_media_view_unique/,
    'names the closest figure',
  );
});

test('the unique impressions names point at the media-viewers metrics shipped in v25.0', () => {
  for (const [dead, live, closest] of [
    ['page_impressions_unique', 'page_total_media_view_unique', 'page_media_view'],
    ['post_impressions_unique', 'post_total_media_view_unique', 'post_media_view'],
  ] as const) {
    const verdict = classifyMetric(dead);
    assert.equal(verdict.status, 'renamed', dead);
    assert.equal(verdict.replacement, live);
    assert.match(verdict.suggestion ?? '', /v25\.0/);
    assert.match(verdict.suggestion ?? '', new RegExp(`"${closest}"`));
    assert.doesNotMatch(verdict.suggestion ?? '', /No deduplicated replacement/);
  }
});

test('page_fan_removes warns that only the unique unfollows metric is documented', () => {
  const verdict = classifyMetric('page_fan_removes');
  assert.equal(verdict.replacement, 'page_daily_unfollows');
  assert.match(verdict.suggestion ?? '', /page_daily_unfollows_unique/);
});

test('the 2025-11 and 2026-06-15 removals are all known to the table', () => {
  const waves: readonly (readonly [string, readonly string[]])[] = [
    [
      '2025-11',
      [
        'page_fans_locale',
        'page_fans_city',
        'page_fans_country',
        'page_impressions_viral',
        'page_impressions_nonviral',
        'post_impressions_fan',
        'post_impressions_nonviral',
      ],
    ],
    [
      '2026-06-15',
      [
        'page_impressions_paid_unique',
        'page_impressions_viral_unique',
        'page_impressions_nonviral_unique',
        'page_posts_impressions',
        'page_posts_impressions_unique',
        'page_posts_impressions_paid',
        'page_posts_impressions_paid_unique',
        'page_posts_impressions_organic_unique',
        'page_posts_impressions_viral',
        'page_posts_impressions_viral_unique',
        'page_posts_impressions_nonviral',
        'page_posts_impressions_nonviral_unique',
        'post_impressions_paid_unique',
        'post_impressions_fan_unique',
        'post_impressions_organic_unique',
        'post_impressions_viral_unique',
        'post_impressions_nonviral_unique',
        'total_video_impressions',
        'total_video_impressions_unique',
        'total_video_impressions_paid',
        'total_video_impressions_paid_unique',
        'total_video_impressions_organic',
        'total_video_impressions_organic_unique',
        'total_video_impressions_viral',
        'total_video_impressions_viral_unique',
        'total_video_impressions_fan',
        'total_video_impressions_fan_unique',
        'total_video_impressions_fan_paid',
        'total_video_impressions_fan_paid_unique',
        'total_video_views_unique',
        'total_video_views_organic_unique',
        'total_video_views_paid_unique',
      ],
    ],
  ];
  for (const [wave, names] of waves) {
    for (const name of names) {
      const verdict = classifyMetric(name);
      assert.equal(verdict.status, 'removed', name);
      assert.equal(verdict.replacement, undefined, name);
      assert.match(
        verdict.suggestion ?? '',
        new RegExp(`${wave} Meta deprecation wave`),
        name,
      );
    }
  }
});

test('classifyMetric passes unknown names through — the table is not a whitelist', () => {
  assert.deepEqual(classifyMetric('page_metric_invented_next_year'), {
    metric: 'page_metric_invented_next_year',
    status: 'ok',
  });
});

test('classifyMetric normalizes case and surrounding space but echoes the input', () => {
  const verdict = classifyMetric('  Page_Impressions ');
  assert.equal(verdict.status, 'renamed');
  assert.equal(verdict.metric, '  Page_Impressions ', 'the caller sees what it sent');
});

test('classifyMetrics preserves the requested order', () => {
  const verdicts = classifyMetrics(['page_media_view', 'page_fans', 'post_impressions']);
  assert.deepEqual(
    verdicts.map((verdict) => verdict.status),
    ['ok', 'renamed', 'renamed'],
  );
});

// ---------------------------------------------------------------------------
// 5. fetchInsights — the request it issues
// ---------------------------------------------------------------------------

test('fetchInsights GETs the insights edge with a comma-joined metric list', async () => {
  const fake = createFakeFbRequest();
  fake.on(() => true, fbOk(insightsBody(series('page_media_view', 'day', days(2, 3)))));

  await fetchInsights(
    fake.fn,
    pageRequest({
      metrics: ['page_media_view', 'page_follows'],
      period: 'day',
      since: '2026-07-01',
      until: '2026-07-02',
      token: 'page-token',
    }),
  );

  const call = fake.lastRequest();
  assert.equal(call?.method, 'GET');
  assert.equal(call?.host, 'graph');
  assert.equal(call?.path, `/${PAGE_ID}/insights`);
  assert.equal(call?.token, 'page-token');
  assert.deepEqual(paramsOf(call), {
    metric: 'page_media_view,page_follows',
    period: 'day',
    since: '2026-07-01',
    until: '2026-07-02',
  });
});

test('fetchInsights defaults the period per scope; a Page always states its window timezone', async () => {
  const fake = createFakeFbRequest();
  fake.on(() => true, fbOk(insightsBody(series('page_media_view', 'day', days(1, 1)))));

  const page = await fetchInsights(fake.fn, pageRequest());
  assert.equal(paramsOf(fake.lastRequest()).period, 'day');
  assert.equal(page.period, 'day');
  // A Page's daily buckets are Pacific Time, so its window is always echoed.
  assert.deepEqual(page.window, {
    boundary: '[since, until)',
    until_inclusive: false,
    timezone: 'America/Los_Angeles',
  });

  fake.reset();
  fake.on(() => true, fbOk(insightsBody(series('post_media_view', 'lifetime', []))));
  const post = await fetchInsights(fake.fn, {
    scope: 'post',
    objectId: POST_ID,
    metrics: ['post_media_view'],
    nowMs: NOW,
  });
  assert.equal(paramsOf(fake.lastRequest()).period, 'lifetime');
  assert.equal(post.period, 'lifetime');
  assert.equal(
    Object.hasOwn(post, 'window'),
    false,
    'no post window without since/until',
  );
});

test('fetchInsights de-duplicates the metric list it sends', async () => {
  const fake = createFakeFbRequest();
  fake.on(() => true, fbOk(insightsBody(series('page_media_view', 'day', days(1, 1)))));

  const result = await fetchInsights(
    fake.fn,
    pageRequest({ metrics: ['page_media_view', 'page_media_view'] }),
  );

  assert.equal(paramsOf(fake.lastRequest()).metric, 'page_media_view');
  assert.deepEqual(result.queriedMetrics, ['page_media_view']);
});

test('fetchInsights validates the window before touching the network', async () => {
  const fake = createFakeFbRequest();
  const err = await rejectsGraph(
    fetchInsights(fake.fn, pageRequest({ since: '2020-01-01', until: '2026-01-01' })),
  );
  assert.match(err.message, /Window too wide/);
  assert.equal(fake.calls.length, 0, 'no request is issued for an invalid window');
});

// ---------------------------------------------------------------------------
// 6. fetchInsights — series, aggregate mode and the row cap (CC-INS-4)
// ---------------------------------------------------------------------------

test('one-day sums exclude a single gauge or unique audience', () => {
  const { metrics } = reshapeInsights(
    insightsBody(
      series('page_follows', 'day', [[end('2026-07-02'), 100]]),
      series('page_total_media_view_unique', 'day', [[end('2026-07-02'), 42]]),
    ),
  );
  assert.equal(flowSum(metrics[0], 1), undefined);
  assert.equal(flowSum(metrics[1], 1), undefined);
});

test('one-day follower flows preserve single summaries and skip a rolling point', async () => {
  const fake = createFakeFbRequest();
  const body = insightsBody(
    series('page_daily_follows', 'day', [[end('2026-07-02'), 5]]),
    series('page_daily_unfollows', 'week', [[end('2026-07-02'), 20]]),
    series('page_daily_unfollows_unique', 'day', [[end('2026-07-02'), 2]]),
  );
  fake.on(() => true, fbOk(body));
  const result = await fetchInsights(
    fake.fn,
    pageRequest({
      metrics: [
        'page_daily_follows',
        'page_daily_unfollows',
        'page_daily_unfollows_unique',
      ],
      period: 'day',
      since: '2026-07-01',
      until: '2026-07-02',
    }),
  );
  assert.ok(result.metrics.every((metric) => metric.aggregation === 'single'));
  const followers = result.derived?.followers;
  assert.equal(followers?.follows, 5);
  assert.equal(followers?.unfollowsMetric, 'page_daily_unfollows_unique');
  assert.equal(followers?.netFlow, 3);
  assert.equal(followers?.consistent, undefined);
});

test('fetchInsights returns flat rows plus summaries in series mode', async () => {
  const fake = createFakeFbRequest();
  fake.on(() => true, fbOk(insightsBody(series('page_media_view', 'day', days(3, 5)))));

  const result = await fetchInsights(fake.fn, pageRequest({ since: '2026-07-01' }));

  assert.equal(result.mode, 'series');
  assert.equal(result.rowsAvailable, 3);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.rows, [
    { metric: 'page_media_view', date: '2026-07-01', value: 5 },
    { metric: 'page_media_view', date: '2026-07-02', value: 5 },
    { metric: 'page_media_view', date: '2026-07-03', value: 5 },
  ]);
  assert.equal(result.metrics[0]?.value, 15);
  assert.equal(result.metrics[0]?.aggregation, 'sum');
  // until defaults to today in Pacific Time (2026-07-20), exclusive.
  assert.deepEqual(result.window, {
    since: '2026-07-01',
    days: 19,
    boundary: '[since, until)',
    until_inclusive: false,
    timezone: 'America/Los_Angeles',
  });
  assert.ok(result.notes.includes(PERIOD_BOUNDARY_NOTE));
  assert.ok(result.notes.includes(PAGE_TIMEZONE_NOTE));
  assert.equal(Object.hasOwn(result, 'derived'), false, 'no follower metric, no derived');
  assert.deepEqual(result.deprecatedMetrics, []);
  assert.deepEqual(result.unavailableMetrics, []);
  assert.deepEqual(result.emptyMetrics, []);
});

test('fetchInsights aggregate mode returns totals only, with no per-point rows', async () => {
  const fake = createFakeFbRequest();
  fake.on(
    () => true,
    fbOk(
      insightsBody(
        series('page_media_view', 'day', days(60, 2)),
        series('page_follows', 'day', days(60, 1)),
      ),
    ),
  );

  const result = await fetchInsights(
    fake.fn,
    pageRequest({
      metrics: ['page_media_view', 'page_follows'],
      aggregate: true,
      // A cap that would bite hard in series mode is irrelevant here.
      maxRows: 10,
    }),
  );

  assert.equal(result.mode, 'aggregate');
  assert.equal(result.rows, undefined);
  assert.equal(Object.hasOwn(result, 'rows'), false, 'the rows key is absent, not empty');
  assert.equal(result.rowsAvailable, 120);
  assert.equal(result.truncated, false, 'aggregate mode never reports row truncation');
  assert.deepEqual(
    result.metrics.map((metric) => [
      metric.metric,
      metric.points,
      metric.aggregation,
      metric.value,
    ]),
    [
      ['page_media_view', 60, 'sum', 120],
      // page_follows is a stock: the latest daily count, not 60 counts summed.
      ['page_follows', 60, 'latest', 1],
    ],
  );
  // page_follows alone cannot be reconciled against daily flows.
  assert.match(result.derived?.followers?.note ?? '', /partial/);
  assert.equal(
    result.notes.some((note) => note.includes('Row cap reached')),
    false,
  );
});

test('fetchInsights explains a rolling-window value, and only then', async () => {
  const fake = createFakeFbRequest();
  fake.on(
    () => true,
    fbOk(insightsBody(series('page_media_view', 'days_28', days(30, 100)))),
  );

  const rolling = await fetchInsights(
    fake.fn,
    pageRequest({ metrics: ['page_media_view'], period: 'days_28', aggregate: true }),
  );
  assert.deepEqual(
    rolling.metrics.map((metric) => [
      metric.metric,
      metric.points,
      metric.aggregation,
      metric.value,
    ]),
    [['page_media_view', 30, 'latest_window', 100]],
  );
  // The note is matched by wording rather than imported as a constant on
  // purpose: reverting the fix must fail THIS assertion, not the module load.
  assert.match(rolling.metrics[0]?.aggregationNote ?? '', /not the sum of all windows/);

  const daily = createFakeFbRequest();
  daily.on(
    () => true,
    fbOk(insightsBody(series('page_media_view', 'day', days(30, 100)))),
  );
  const summed = await fetchInsights(
    daily.fn,
    pageRequest({ metrics: ['page_media_view'], aggregate: true }),
  );
  assert.equal(summed.metrics[0]?.value, 3000, 'a daily series is still a real sum');
  assert.equal(summed.metrics[0]?.aggregation, 'sum');
  assert.equal(
    summed.metrics[0]?.aggregationNote,
    undefined,
    'a disjoint period carries no rolling-window note',
  );
});

test('fetchInsights caps rows and says so, with actionable advice', async () => {
  const fake = createFakeFbRequest();
  fake.on(() => true, fbOk(insightsBody(series('page_media_view', 'day', days(30, 1)))));

  const result = await fetchInsights(fake.fn, pageRequest({ maxRows: 10 }));

  assert.equal(result.truncated, true);
  assert.equal(result.rows?.length, 10);
  assert.equal(result.rowsAvailable, 30, 'the honest available count is still reported');
  const note = result.notes.find((entry) => entry.includes('Row cap reached'));
  assert.ok(note, 'a truncation note is emitted');
  assert.match(note, /kept the first 10 of 30 data points and dropped 20/);
  assert.match(note, /aggregate:true/);
  assert.match(note, /narrow the window/);
});

test('fetchInsights leaves a result inside the default row cap untruncated', async () => {
  const fake = createFakeFbRequest();
  const pointCount = 90;
  assert.ok(pointCount < INSIGHTS_MAX_ROWS, 'fixture must fit inside the default cap');
  fake.on(
    () => true,
    fbOk(insightsBody(series('page_media_view', 'day', days(pointCount, 1)))),
  );

  const result = await fetchInsights(fake.fn, pageRequest());
  assert.equal(result.truncated, false);
  assert.equal(result.rows?.length, pointCount);
  assert.equal(
    result.notes.some((note) => note.includes('Row cap reached')),
    false,
  );
});

// ---------------------------------------------------------------------------
// 7. fetchInsights — dead metrics, empty metrics, unavailable metrics
// ---------------------------------------------------------------------------

test('fetchInsights drops a renamed metric and returns the rename suggestion', async () => {
  const fake = createFakeFbRequest();
  fake.on(() => true, fbOk(insightsBody(series('page_media_view', 'day', days(2, 4)))));

  const result = await fetchInsights(
    fake.fn,
    pageRequest({ metrics: ['page_impressions', 'page_media_view'] }),
  );

  assert.equal(
    paramsOf(fake.lastRequest()).metric,
    'page_media_view',
    'the dead name never reaches Graph — it would fail the whole call',
  );
  assert.deepEqual(result.queriedMetrics, ['page_media_view']);
  assert.equal(result.deprecatedMetrics.length, 1);
  assert.equal(result.deprecatedMetrics[0]?.metric, 'page_impressions');
  assert.equal(result.deprecatedMetrics[0]?.status, 'renamed');
  assert.match(result.deprecatedMetrics[0]?.suggestion ?? '', /page_media_view/);
  assert.ok(
    result.notes.some((note) => note.includes('Dropped 1 deprecated metric name(s)')),
  );
  assert.equal(result.rows?.length, 2, 'the live metric is still read');
});

test('a metric typed in the wrong case is answered, not declared unavailable', async () => {
  const fake = createFakeFbRequest();
  fake.on(() => true, fbOk(insightsBody(series('page_media_view', 'day', days(2, 5)))));

  const result = await fetchInsights(
    fake.fn,
    pageRequest({ metrics: ['Page_Media_View'] }),
  );

  // Graph speaks lower-case snake_case and echoes that spelling back in `name`.
  // Matching the caller's casing against the reply would hand the model the rows
  // AND a note saying the metric does not exist.
  assert.equal(paramsOf(fake.lastRequest()).metric, 'page_media_view');
  assert.deepEqual(result.queriedMetrics, ['page_media_view']);
  assert.deepEqual(result.unavailableMetrics, []);
  assert.equal(result.rows?.length, 2);
});

test('both spellings of one metric are requested once, not twice', async () => {
  const fake = createFakeFbRequest();
  fake.on(() => true, fbOk(insightsBody(series('page_media_view', 'day', days(1, 3)))));

  const result = await fetchInsights(
    fake.fn,
    pageRequest({ metrics: ['page_media_view', 'PAGE_MEDIA_VIEW'] }),
  );

  assert.equal(paramsOf(fake.lastRequest()).metric, 'page_media_view');
  assert.deepEqual(result.queriedMetrics, ['page_media_view']);
  assert.deepEqual(result.unavailableMetrics, []);
});

test('a deprecated metric is recognised whatever case it was typed in', () => {
  const verdict = classifyMetric('PAGE_IMPRESSIONS');

  assert.equal(verdict.status, 'renamed');
  assert.equal(verdict.replacement, 'page_media_view');
  // The suggestion is read by whoever typed the name, so the verdict echoes
  // their spelling rather than the canonical one.
  assert.equal(verdict.metric, 'PAGE_IMPRESSIONS');
});

test('fetchInsights answers a fully deprecated request without any HTTP call', async () => {
  const fake = createFakeFbRequest();

  const result = await fetchInsights(
    fake.fn,
    pageRequest({ metrics: ['page_impressions', 'page_fans'] }),
  );

  assert.equal(fake.calls.length, 0, 'nothing live to ask for, so nothing is asked');
  assert.deepEqual(result.queriedMetrics, []);
  assert.deepEqual(result.rows, []);
  assert.equal(result.rowsAvailable, 0);
  assert.deepEqual(
    result.deprecatedMetrics.map((verdict) => verdict.replacement),
    ['page_media_view', 'page_follows'],
  );
  assert.equal(result.notes.length, 1);
  assert.match(result.notes[0] ?? '', /No live metric name remained/);
});

test('fetchInsights separates a valid-but-empty metric from an invalid one', async () => {
  const fake = createFakeFbRequest();
  fake.on(
    () => true,
    fbOk(
      insightsBody(
        series('page_media_view', 'day', days(2, 7)),
        // Graph accepted this metric and answered with no data points at all.
        series('page_daily_follows', 'day', []),
        // `page_views_total` is simply absent from the response.
      ),
    ),
  );

  const result = await fetchInsights(
    fake.fn,
    pageRequest({
      metrics: ['page_media_view', 'page_daily_follows', 'page_views_total'],
    }),
  );

  assert.deepEqual(result.emptyMetrics, ['page_daily_follows']);
  assert.deepEqual(result.unavailableMetrics, ['page_views_total']);

  const emptyNote = result.notes.find((note) => note.startsWith('Valid but empty'));
  assert.ok(emptyNote, 'the valid-but-no-data case is called out');
  assert.match(emptyNote, /page_daily_follows/);

  const invalidNote = result.notes.find((note) =>
    note.startsWith('Graph returned no entry'),
  );
  assert.ok(invalidNote, 'the invalid-name case is called out separately');
  assert.match(invalidNote, /page_views_total/);
  assert.match(
    invalidNote,
    /not valid for this object or for the pinned Graph API version/,
  );
  assert.match(invalidNote, /different from a valid metric with no data/);
});

test('fetchInsights explains an all-empty Page result with the eligibility floor', async () => {
  const fake = createFakeFbRequest();
  fake.on(() => true, fbOk(insightsBody(series('page_media_view', 'day', []))));

  const result = await fetchInsights(fake.fn, pageRequest());

  assert.ok(result.notes.includes(PAGE_ELIGIBILITY_NOTE));
  assert.match(PAGE_ELIGIBILITY_NOTE, /fewer than 100 likes\/followers/);
  assert.match(PAGE_ELIGIBILITY_NOTE, /read_insights/);
  assert.match(PAGE_ELIGIBILITY_NOTE, /ANALYZE/);
});

test('fetchInsights explains an all-empty post result as lag, or a Reel', async () => {
  const fake = createFakeFbRequest();
  fake.on(() => true, fbOk(insightsBody(series('post_media_view', 'lifetime', []))));

  const result = await fetchInsights(fake.fn, {
    scope: 'post',
    objectId: POST_ID,
    metrics: ['post_media_view'],
    nowMs: NOW,
  });

  assert.ok(result.notes.includes(POST_EMPTY_NOTE));
  assert.ok(!result.notes.includes(PAGE_ELIGIBILITY_NOTE));
  assert.match(POST_EMPTY_NOTE, /video_insights/, 'Reels are named as living elsewhere');
  assert.match(
    POST_EMPTY_NOTE,
    /facebook_get_reel_insights/,
    'and the tool that actually reaches them is named',
  );
});

test('an all-empty series also names the user-token trap, in both scopes (CC-AUTH-2)', async () => {
  const fake = createFakeFbRequest();
  fake.on(() => true, fbOk(insightsBody(series('page_media_view', 'day', []))));

  const page = await fetchInsights(fake.fn, pageRequest());
  assert.ok(page.notes.includes(INSIGHTS_TOKEN_EMPTY_HINT));

  fake.reset();
  fake.on(() => true, fbOk(insightsBody(series('post_media_view', 'lifetime', []))));

  const post = await fetchInsights(fake.fn, {
    scope: 'post',
    objectId: POST_ID,
    metrics: ['post_media_view'],
    nowMs: NOW,
  });
  assert.ok(post.notes.includes(INSIGHTS_TOKEN_EMPTY_HINT));
  assert.match(INSIGHTS_TOKEN_EMPTY_HINT, /facebook_whoami/, 'it names the check to run');
  assert.match(INSIGHTS_TOKEN_EMPTY_HINT, /does not error/, 'the failure is silent');
});

test('a series with data carries no user-token hint', async () => {
  const fake = createFakeFbRequest();
  fake.on(() => true, fbOk(insightsBody(series('page_media_view', 'day', days(3, 1)))));

  const result = await fetchInsights(fake.fn, pageRequest());

  assert.ok(!result.notes.includes(INSIGHTS_TOKEN_EMPTY_HINT));
});

test('a zero-entry body is explained like an empty series (CC-AUTH-2, CC-INS-2)', async () => {
  // "Silent empty data" has two possible wire shapes and doc 09 pins neither:
  // entries whose `values` array is empty (covered by the tests above), and a
  // body carrying no entries at all. The explanation must not depend on which
  // one Graph chose — a below-floor Page and a user-token read are the same
  // failure either way.
  const cases: readonly { readonly request: InsightsRequest; readonly note: string }[] = [
    { request: pageRequest(), note: PAGE_ELIGIBILITY_NOTE },
    {
      request: {
        scope: 'post',
        objectId: POST_ID,
        metrics: ['post_media_view'],
        nowMs: NOW,
      },
      note: POST_EMPTY_NOTE,
    },
    { request: reelRequest(), note: REEL_EMPTY_NOTE },
  ];

  for (const { request, note } of cases) {
    const fake = createFakeFbRequest();
    fake.on(() => true, fbOk(insightsBody()));

    const result = await fetchInsights(fake.fn, request);

    assert.ok(
      result.notes.includes(note),
      `${request.scope}: the scope explanation is missing`,
    );
    assert.ok(
      result.notes.includes(INSIGHTS_TOKEN_EMPTY_HINT),
      `${request.scope}: the user-token trap is missing`,
    );
  }
});

// ---------------------------------------------------------------------------
// 8. fetchInsights — freshness (CC-INS-6) and metric-error enrichment
// ---------------------------------------------------------------------------

test('fetchInsights warns about the insights lag when the window reaches today', async () => {
  const fake = createFakeFbRequest();
  fake.on(() => true, fbOk(insightsBody(series('page_media_view', 'day', days(3, 1)))));

  const open = await fetchInsights(fake.fn, pageRequest());
  assert.ok(open.notes.includes(FRESHNESS_NOTE), 'an open-ended window may still lag');

  fake.reset();
  fake.on(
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
  const closed = await fetchInsights(
    fake.fn,
    pageRequest({ since: '2026-07-01', until: '2026-07-10' }),
  );
  assert.equal(
    closed.notes.includes(FRESHNESS_NOTE),
    false,
    'a window that ended in the past is already settled',
  );
});

test('fetchInsights enriches a Graph metric error and preserves its identity', async () => {
  const fake = createFakeFbRequest();
  const original = new GraphApiError(
    '(#100) metric[0] must be one of the following values',
    {
      code: 100,
      subcode: 1_234,
      type: 'OAuthException',
      fbtraceId: 'trace-xyz',
      httpStatus: 400,
      action: {
        category: 'validation',
        retryable: false,
        operatorText: 'fix the arguments',
      },
    },
  );
  fake.on(() => true, fbErr(original));

  const err = await rejectsGraph(
    fetchInsights(fake.fn, pageRequest({ metrics: ['page_media_view', 'page_views'] })),
  );

  assert.match(err.message, /must be one of the following values/);
  assert.match(err.message, /NO metric was read/);
  assert.match(err.message, /one metric at a time/);
  assert.match(err.message, /rename table/, 'no known-dead name was in the request');
  assert.equal(err.code, 100);
  assert.equal(err.subcode, 1_234);
  assert.equal(err.type, 'OAuthException');
  assert.equal(err.fbtraceId, 'trace-xyz');
  assert.equal(err.httpStatus, 400);
  assert.equal(err.action?.category, 'validation');
  assert.equal(err.cause, original, 'the original error stays reachable as the cause');
});

test('fetchInsights names known-dead metrics when Graph rejects the metric list', async () => {
  const fake = createFakeFbRequest();
  fake.on(
    () => true,
    fbErr(
      new GraphApiError('(#3001) The value for metric is invalid', {
        code: 3_001,
        httpStatus: 400,
      }),
    ),
  );

  // `page_fans` is dropped before the call; `page_vieuws_total` is a typo the
  // table cannot know, so Graph is the one that objects — and the rejection
  // still carries the rename advice for the name we do recognize.
  const err = await rejectsGraph(
    fetchInsights(fake.fn, pageRequest({ metrics: ['page_fans', 'page_vieuws_total'] })),
  );

  assert.equal(paramsOf(fake.lastRequest()).metric, 'page_vieuws_total');
  assert.equal(err.code, 3_001);
  assert.match(err.message, /Graph rejected the metric list/);
  assert.match(err.message, /Known-dead names in this request/);
  assert.match(err.message, /page_follows/);
});

test('fetchInsights passes a non-metric Graph error through untouched', async () => {
  const fake = createFakeFbRequest();
  const original = new GraphApiError('(#190) Error validating access token', {
    code: 190,
    httpStatus: 401,
  });
  fake.on(() => true, fbErr(original));

  const err = await rejectsGraph(fetchInsights(fake.fn, pageRequest()));
  assert.equal(err, original, 'only metric-validation failures are rewritten');
});

// ---------------------------------------------------------------------------
// The `reel` scope — /video_insights (G-TOOL-2)
// ---------------------------------------------------------------------------

/** A Reel is addressed by its bare video ID, never a `{page}_{post}` composite. */
const VIDEO_ID = '987654321';

function reelRequest(overrides: Partial<InsightsRequest> = {}): InsightsRequest {
  return {
    scope: 'reel',
    objectId: VIDEO_ID,
    metrics: ['blue_reels_play_count'],
    nowMs: NOW,
    ...overrides,
  };
}

test('the reel scope reads /video_insights and defaults to lifetime', async () => {
  const fake = createFakeFbRequest();
  fake.on(
    () => true,
    fbOk(
      insightsBody(
        series('blue_reels_play_count', 'lifetime', [[end('2026-07-01'), 42]]),
      ),
    ),
  );

  const result = await fetchInsights(fake.fn, reelRequest());

  const call = fake.lastRequest();
  assert.ok(call, 'expected a captured request');
  assert.equal(call.path, `/${VIDEO_ID}/video_insights`);
  assert.equal(paramsOf(call).period, 'lifetime');
  assert.equal(result.period, 'lifetime');
});

test('the page and post scopes keep reading /insights', async () => {
  const fake = createFakeFbRequest();
  fake.on(() => true, fbOk(insightsBody(series('page_media_view', 'day', []))));

  await fetchInsights(fake.fn, pageRequest());
  assert.equal(fake.lastRequest()?.path, `/${PAGE_ID}/insights`);

  await fetchInsights(fake.fn, {
    scope: 'post',
    objectId: POST_ID,
    metrics: ['post_media_view'],
    nowMs: NOW,
  });
  assert.equal(fake.lastRequest()?.path, `/${POST_ID}/insights`);
});

test('an explicit period still wins on the reel scope', async () => {
  const fake = createFakeFbRequest();
  fake.on(() => true, fbOk(insightsBody(series('blue_reels_play_count', 'day', []))));

  await fetchInsights(fake.fn, reelRequest({ period: 'day' }));
  assert.equal(paramsOf(fake.lastRequest()).period, 'day');
});

test('an all-empty reel result is explained by ID, publish state and lag', async () => {
  const fake = createFakeFbRequest();
  fake.on(
    () => true,
    fbOk(insightsBody(series('blue_reels_play_count', 'lifetime', []))),
  );

  const result = await fetchInsights(fake.fn, reelRequest());

  assert.ok(result.notes.includes(REEL_EMPTY_NOTE));
  assert.ok(
    !result.notes.includes(POST_EMPTY_NOTE),
    'the post explanation does not leak',
  );
  assert.ok(
    !result.notes.includes(PAGE_ELIGIBILITY_NOTE),
    'the Page floor does not leak',
  );
  // The user-token trap is scope-independent: a USER token answers empty here too.
  assert.ok(result.notes.includes(INSIGHTS_TOKEN_EMPTY_HINT));
  assert.match(REEL_EMPTY_NOTE, /VIDEO id/);
  assert.match(REEL_EMPTY_NOTE, /PUBLISHED/);
});

test('an unavailable reel metric is sent to the video vocabulary, not the doctor', async () => {
  const fake = createFakeFbRequest();
  fake.on(
    () => true,
    fbOk(
      insightsBody(series('blue_reels_play_count', 'lifetime', [[end('2026-07-01'), 1]])),
    ),
  );

  const result = await fetchInsights(
    fake.fn,
    reelRequest({ metrics: ['blue_reels_play_count', 'page_media_view'] }),
  );

  assert.deepEqual(result.unavailableMetrics, ['page_media_view']);
  const note = result.notes.find((entry) => entry.includes('no entry for'));
  assert.ok(note, 'the unavailable metric is reported');
  assert.match(note, /video_insights vocabulary/);
  assert.doesNotMatch(note, /run the doctor/);
});

test('the doctor probe hint survives on the page and post scopes', async () => {
  const fake = createFakeFbRequest();
  fake.on(
    () => true,
    fbOk(insightsBody(series('page_media_view', 'day', [[end('2026-07-01'), 1]]))),
  );

  const result = await fetchInsights(
    fake.fn,
    pageRequest({ metrics: ['page_media_view', 'page_bogus_metric'] }),
  );

  const note = result.notes.find((entry) => entry.includes('no entry for'));
  assert.ok(note, 'the unavailable metric is reported');
  assert.match(note, /run the doctor/);
});

test('the reel scope shares the reshape contract: rows, cap and aggregate', async () => {
  const fake = createFakeFbRequest();
  fake.on(
    () => true,
    fbOk(insightsBody(series('post_video_view_time', 'lifetime', days(40, 3)))),
  );

  const capped = await fetchInsights(fake.fn, reelRequest({ maxRows: 5 }));
  assert.equal(capped.rows?.length, 5);
  assert.equal(capped.rowsAvailable, 40);
  assert.equal(capped.truncated, true);

  const totals = await fetchInsights(fake.fn, reelRequest({ aggregate: true }));
  assert.equal(totals.mode, 'aggregate');
  assert.equal(totals.rows, undefined);
  // Forty `lifetime` points are forty cumulative snapshots of the same
  // counter, so the honest value is the newest one — not 40 × 3 = 120.
  assert.deepEqual(
    totals.metrics.map((metric) => [
      metric.metric,
      metric.points,
      metric.aggregation,
      metric.value,
    ]),
    [['post_video_view_time', 40, 'latest', 3]],
  );
});

test('a metric Graph echoes back in another casing is not reported as unavailable', async () => {
  const fake = createFakeFbRequest();
  // The request side is folded to canonical snake_case; the REPLY side was
  // compared verbatim. An entry whose `name` comes back cased or padded
  // differently therefore misses the match, and the caller is handed the
  // metric's own rows together with a note swearing the name is not valid for
  // this object — the numbers and the denial in the same payload.
  fake.on(() => true, fbOk(insightsBody(series(' Page_Media_View ', 'day', days(2, 7)))));

  const result = await fetchInsights(fake.fn, pageRequest());

  assert.deepEqual(result.unavailableMetrics, []);
  assert.equal(
    result.notes.some((note) => note.startsWith('Graph returned no entry')),
    false,
  );
});

// ---------------------------------------------------------------------------
// Wave 12 — what the caller is told about a rejection, a cap and a boundary
// ---------------------------------------------------------------------------

test("an enriched metric error keeps Graph's user-facing title and message", async () => {
  // The server surfaces `userTitle` / `userMessage` to the caller as their own
  // fields (the only human-readable reason on many Graph refusals). Rebuilding
  // the error with the suggestions attached must carry them over, not drop them.
  const fake = createFakeFbRequest();
  fake.on(
    () => true,
    fbErr(
      new GraphApiError('(#100) The value must be a valid insights metric', {
        code: 100,
        httpStatus: 400,
        userTitle: 'Invalid metric',
        userMessage: 'page_vieuws_total is not a metric this Page supports.',
      }),
    ),
  );

  const err = await rejectsGraph(
    fetchInsights(fake.fn, pageRequest({ metrics: ['page_vieuws_total'] })),
  );

  assert.match(err.message, /NO metric was read/, 'the error was enriched');
  assert.equal(err.userTitle, 'Invalid metric');
  assert.equal(err.userMessage, 'page_vieuws_total is not a metric this Page supports.');
});

test('a row cap that cuts across metrics names which series lost rows', async () => {
  // Rows are emitted metric by metric in Graph's order, so the cap keeps the
  // first metrics whole and drops the tail metrics entirely. Without naming
  // them, a partially kept series reads as a complete one ending early, and a
  // fully cut metric looks like it simply had no rows.
  const fake = createFakeFbRequest();
  fake.on(
    () => true,
    fbOk(
      insightsBody(
        series('page_media_view', 'day', days(5, 1)),
        series('page_post_engagements', 'day', days(5, 2)),
        series('page_follows', 'day', days(5, 3)),
      ),
    ),
  );

  const result = await fetchInsights(
    fake.fn,
    pageRequest({
      metrics: ['page_media_view', 'page_post_engagements', 'page_follows'],
      maxRows: 7,
    }),
  );

  assert.equal(result.rows?.length, 7);
  const note = result.notes.find((entry) => entry.includes('Row cap reached'));
  assert.ok(note, 'a truncation note is emitted');
  assert.match(note, /kept the first 7 of 15 data points and dropped 8/);
  assert.match(note, /page_post_engagements \(kept 2 of 5\)/);
  assert.match(note, /page_follows \(kept 0 of 5\)/);
  assert.doesNotMatch(note, /page_media_view \(/, 'a fully kept series is not listed');
});

test('firstEnd / lastEnd are the real window boundaries whatever order Graph sent', () => {
  // `value` already picks the newest point by date; the boundaries were taken
  // by array position, so a newest-first body reported firstEnd AFTER lastEnd.
  const out = reshapeInsights(
    insightsBody(
      series('page_media_view', 'day', [
        [end('2026-07-03'), 3],
        [end('2026-07-01'), 1],
        [end('2026-07-02'), 2],
      ]),
    ),
  );
  assert.equal(out.metrics[0]?.firstEnd, end('2026-07-01'));
  assert.equal(out.metrics[0]?.lastEnd, end('2026-07-03'));
});

// ---------------------------------------------------------------------------
// Wave 20 — metric index, unsupported period, empty breakdown map
// ---------------------------------------------------------------------------

test("a Graph metric[N] rejection names the metric at N in the list actually sent, not the caller's", async () => {
  // The caller's list is ['page_fans', 'page_media_view', 'page_vieuws'].
  // `page_fans` is dropped before the call, so Graph sees
  // 'page_media_view,page_vieuws' and its `metric[1]` is `page_vieuws`. Read
  // against the caller's own list, index 1 is the VALID `page_media_view` —
  // which is the name that must survive the re-read.
  const fake = createFakeFbRequest();
  fake.on(
    (req) =>
      req.protocol === 'json' && req.params?.metric === 'page_media_view,page_vieuws',
    fbErr(
      new GraphApiError('(#100) metric[1] must be one of the following values: a, b', {
        code: 100,
        httpStatus: 400,
      }),
    ),
  );
  fake.on(
    (req) => req.protocol === 'json' && req.params?.metric === 'page_media_view',
    fbOk(insightsBody(series('page_media_view', 'day', days(1, 3)))),
  );

  const result = await fetchInsights(
    fake.fn,
    pageRequest({ metrics: ['page_fans', 'page_media_view', 'page_vieuws'] }),
  );

  assert.equal(paramsOf(fake.calls[0]).metric, 'page_media_view,page_vieuws');
  assert.equal(paramsOf(fake.lastRequest()).metric, 'page_media_view');
  const rejected = result.rejectedMetrics ?? [];
  assert.deepEqual(
    rejected.map((entry) => entry.metric),
    ['page_vieuws'],
  );
  assert.match(
    rejected[0]?.reason ?? '',
    /metric\[1\] of the list sent \("page_media_view,page_vieuws"\)/,
    'the sent list is quoted',
  );
  assert.deepEqual(
    result.rows?.map((row) => row.metric),
    ['page_media_view'],
  );
});

test('a metric Graph omits or leaves empty is not blamed on its name alone when the period may be the cause', async () => {
  // Graph omits (or empties) a metric/period pair it does not serve instead of
  // failing the call; the tool description promises the notes say so.
  const fake = createFakeFbRequest();
  fake.on(
    () => true,
    fbOk(
      insightsBody(
        series('page_media_view', 'week', days(2, 7)),
        series('page_daily_follows', 'week', []),
      ),
    ),
  );

  const result = await fetchInsights(
    fake.fn,
    pageRequest({
      period: 'week',
      metrics: ['page_media_view', 'page_daily_follows', 'page_views_total'],
    }),
  );

  const invalidNote = result.notes.find((note) =>
    note.startsWith('Graph returned no entry'),
  );
  assert.ok(invalidNote);
  assert.match(invalidNote, /period "week"/);
  const emptyNote = result.notes.find((note) => note.startsWith('Valid but empty'));
  assert.ok(emptyNote);
  assert.match(emptyNote, /period "week"/);
});

test('a rolling series whose newest point is an empty breakdown map gets no scalar, not an older window', () => {
  // `{}` is a point Graph DID return — a breakdown with no keys. Skipping it
  // made the previous window's 5 the "latest" 28-day total; a breakdown series
  // now gets no scalar at all, and the boundary still counts the `{}` point.
  const out = reshapeInsights(
    insightsBody(
      series('page_actions_post_reactions_total', 'days_28', [
        [end('2026-07-01'), { like: 5 }],
        [end('2026-07-02'), {}],
      ]),
    ),
  );
  assert.equal(out.metrics[0]?.aggregation, 'none');
  assert.equal(out.metrics[0]?.value, undefined);
  assert.equal(out.metrics[0]?.lastEnd, end('2026-07-02'));
  assert.equal(out.metrics[0]?.points, 1, 'the empty map adds no row');
});

// ---------------------------------------------------------------------------
// Wave 26 — a located metric rejection, and a metric read on the wrong edge
// ---------------------------------------------------------------------------

/** Match a request by the comma-joined metric list it sent. */
function sentMetrics(list: string): (req: FbRequest) => boolean {
  return (req) => req.protocol === 'json' && req.params?.metric === list;
}

test('a metric[N] rejection drops that one name and still answers the rest', async () => {
  // Graph names the offending entry, so the other names are provably fine:
  // failing the whole read threw away numbers a second GET returns.
  const fake = createFakeFbRequest();
  fake.on(
    sentMetrics('page_media_view,page_vieuws'),
    fbErr(
      new GraphApiError('(#100) metric[1] must be one of the following values: a, b', {
        code: 100,
        httpStatus: 400,
      }),
    ),
  );
  fake.on(
    sentMetrics('page_media_view'),
    fbOk(insightsBody(series('page_media_view', 'day', days(2, 4)))),
  );

  const result = await fetchInsights(
    fake.fn,
    pageRequest({ metrics: ['page_media_view', 'page_vieuws'] }),
  );

  assert.equal(fake.calls.length, 2);
  assert.deepEqual(
    result.rows?.map((row) => [row.metric, row.value]),
    [
      ['page_media_view', 4],
      ['page_media_view', 4],
    ],
  );
  assert.deepEqual(
    result.rejectedMetrics?.map((entry) => entry.metric),
    ['page_vieuws'],
  );
  assert.deepEqual(result.unavailableMetrics, [], 'rejected is not also unavailable');
  const note = result.notes.find((n) => n.includes('page_vieuws'));
  assert.ok(note, 'a note names the rejected metric');
  assert.match(note, /rejected/i);
});

test('a located rejection of every name still fails, naming each rejected name', async () => {
  const fake = createFakeFbRequest();
  fake.on(
    sentMetrics('page_vieuws,page_clikcs'),
    fbErr(
      new GraphApiError('(#100) metric[0] must be one of the following values: a', {
        code: 100,
        httpStatus: 400,
      }),
    ),
  );
  fake.on(
    sentMetrics('page_clikcs'),
    fbErr(
      new GraphApiError('(#100) metric[0] must be one of the following values: a', {
        code: 100,
        httpStatus: 400,
      }),
    ),
  );

  const err = await rejectsGraph(
    fetchInsights(fake.fn, pageRequest({ metrics: ['page_vieuws', 'page_clikcs'] })),
  );
  assert.equal(fake.calls.length, 2);
  assert.match(err.message, /NO metric was read/);
  assert.match(err.message, /metric\[0\] is "page_clikcs"/);
  assert.match(err.message, /"page_vieuws"/, 'the name dropped earlier is named too');
});

test('a Page metric rejected on the post edge is named as a Page metric, not a typo', async () => {
  const fake = createFakeFbRequest();
  fake.on(
    () => true,
    fbErr(
      new GraphApiError('(#100) The value must be a valid insights metric', {
        code: 100,
        httpStatus: 400,
      }),
    ),
  );

  const err = await rejectsGraph(
    fetchInsights(fake.fn, {
      scope: 'post',
      objectId: POST_ID,
      metrics: ['page_media_view'],
      nowMs: NOW,
    }),
  );
  assert.match(err.message, /"page_media_view" is a Page-level metric/);
  assert.match(err.message, /facebook_get_page_insights/);
  assert.doesNotMatch(err.message, /either a typo or unsupported/);
});

test('a post metric rejected on the Page edge is named as a post metric', async () => {
  const fake = createFakeFbRequest();
  fake.on(
    () => true,
    fbErr(
      new GraphApiError('(#100) The value must be a valid insights metric', {
        code: 100,
        httpStatus: 400,
      }),
    ),
  );

  const err = await rejectsGraph(
    fetchInsights(fake.fn, pageRequest({ metrics: ['post_clicks'] })),
  );
  assert.match(err.message, /"post_clicks" is a post-level metric/);
  assert.match(err.message, /facebook_get_posts_insights/);
  assert.doesNotMatch(err.message, /either a typo or unsupported/);
});

// ---------------------------------------------------------------------------
// v2 — the semantics-aware contract (kind / aggregation, [since, until), PT)
// ---------------------------------------------------------------------------

test('a unique-audience daily series is not summed; its days_28 window is the latest one', () => {
  const out = reshapeInsights(
    insightsBody(
      series('page_total_media_view_unique', 'day', days(3, 40)),
      series('page_total_media_view_unique', 'days_28', days(3, 90)),
    ),
  );
  const [daily, rolling] = out.metrics;
  assert.equal(daily?.kind, 'unique');
  assert.equal(daily?.aggregation, 'none');
  assert.equal(daily?.value, undefined, 'three overlapping daily reaches are not 120');
  assert.equal(daily?.firstValue, 40);
  assert.match(daily?.aggregationNote ?? '', /Unique-audience/);
  assert.equal(rolling?.kind, 'unique');
  assert.equal(rolling?.aggregation, 'latest_window');
  assert.equal(rolling?.value, 90);
});

test('a metric outside the verified semantics table gets no day-series scalar', () => {
  const out = reshapeInsights(
    insightsBody(series('page_mystery_metric', 'day', days(3, 1))),
  );
  assert.equal(out.metrics[0]?.kind, 'unknown');
  assert.equal(out.metrics[0]?.aggregation, 'none');
  assert.match(
    out.metrics[0]?.aggregationNote ?? '',
    /not in the verified semantics table/,
  );
});

test('no summary carries the removed v1 total / totalIsLatest fields', () => {
  const out = reshapeInsights(
    insightsBody(
      series('page_media_view', 'day', days(3, 5)),
      series('page_follows', 'day', days(3, 9)),
      series('page_media_view', 'days_28', days(3, 7)),
      series('post_media_view', 'lifetime', days(2, 4)),
    ),
  );
  for (const summary of out.metrics) {
    assert.equal(Object.hasOwn(summary, 'total'), false, summary.metric);
    assert.equal(Object.hasOwn(summary, 'totalIsLatest'), false, summary.metric);
  }
});

test('checkWindow refuses since = until: until is exclusive, so the window is empty', () => {
  const err = throwsGraph(() =>
    checkWindow({ scope: 'page', since: '2026-07-10', until: '2026-07-10', nowMs: NOW }),
  );
  assert.equal(err.action?.category, 'validation');
  assert.match(err.message, /empty window/);
  assert.match(err.message, /until is exclusive/);
  assert.match(err.message, /day after/);
});

test('the window timezone is Pacific Time for a Page and UTC for posts and Reels', () => {
  assert.equal(insightsTimezone('page'), 'America/Los_Angeles');
  assert.equal(insightsTimezone('post'), 'UTC');
  assert.equal(insightsTimezone('reel'), 'UTC');
  // 2026-07-21T03:00Z is still 2026-07-20 in Los Angeles: a lone Page since is
  // measured against the Pacific date, a post since against the UTC one.
  const lateUtc = Date.parse('2026-07-21T03:00:00Z');
  assert.equal(
    checkWindow({ scope: 'page', since: '2026-07-18', nowMs: lateUtc }).days,
    2,
  );
  assert.equal(
    checkWindow({ scope: 'post', since: '2026-07-18', nowMs: lateUtc }).days,
    3,
  );
});

test('a Page window across the DST switch counts calendar days and keeps the real boundaries', () => {
  // Pacific midnight is 07:00Z under PDT and 08:00Z under PST (DST ends
  // 2026-11-01): the window is still 30 calendar days, and each end_time keeps
  // its own offset while its date stays the Pacific calendar date.
  const window = checkWindow({
    scope: 'page',
    since: '2026-10-15',
    until: '2026-11-14',
    nowMs: Date.parse('2026-11-20T12:00:00Z'),
  });
  assert.equal(window.days, 30);
  assert.equal(window.timezone, 'America/Los_Angeles');

  const out = reshapeInsights(
    insightsBody(
      series('page_media_view', 'day', [
        ['2026-10-16T07:00:00+0000', 3],
        ['2026-11-14T08:00:00+0000', 4],
      ]),
    ),
  );
  assert.deepEqual(
    out.rows.map((row) => row.date),
    ['2026-10-16', '2026-11-14'],
  );
  assert.equal(out.metrics[0]?.firstEnd, '2026-10-16T07:00:00+0000');
  assert.equal(out.metrics[0]?.lastEnd, '2026-11-14T08:00:00+0000');
});

test('previousWindow is the same-length window ending where this one starts', () => {
  const window = checkWindow({
    scope: 'page',
    since: '2026-07-01',
    until: '2026-07-08',
    nowMs: NOW,
  });
  assert.deepEqual(previousWindow(window), {
    since: '2026-06-24',
    until: '2026-07-01',
    days: 7,
    boundary: '[since, until)',
    until_inclusive: false,
    timezone: 'America/Los_Angeles',
  });
  assert.equal(previousWindow(checkWindow({ scope: 'page', nowMs: NOW })), undefined);
});

test('derived.followers reconciles the stock change with daily follows minus unfollows', async () => {
  const fake = createFakeFbRequest();
  fake.on(
    () => true,
    fbOk(
      insightsBody(
        series('page_follows', 'day', [
          [end('2026-07-01'), 860],
          [end('2026-07-02'), 870],
          [end('2026-07-03'), 882],
        ]),
        series('page_daily_follows', 'day', [
          [end('2026-07-01'), 10],
          [end('2026-07-02'), 11],
          [end('2026-07-03'), 10],
        ]),
        series('page_daily_unfollows', 'day', [
          [end('2026-07-01'), 3],
          [end('2026-07-02'), 3],
          [end('2026-07-03'), 3],
        ]),
      ),
    ),
  );
  const result = await fetchInsights(
    fake.fn,
    pageRequest({
      metrics: ['page_follows', 'page_daily_follows', 'page_daily_unfollows'],
      since: '2026-07-01',
      until: '2026-07-04',
      aggregate: true,
    }),
  );
  const followers = result.derived?.followers;
  assert.ok(followers);
  assert.equal(followers.start, 860);
  assert.equal(followers.end, 882);
  assert.equal(followers.stockChange, 22);
  assert.equal(followers.follows, 31);
  assert.equal(followers.unfollows, 9);
  assert.equal(followers.unfollowsMetric, 'page_daily_unfollows');
  assert.equal(followers.netFlow, 22);
  assert.equal(followers.discrepancy, 0);
  assert.equal(followers.consistent, true);
  assert.match(followers.note, /reconciles exactly/);
});

test('follower reconciliation falls back to the unique unfollows flow and flags a mismatch', () => {
  const out = reshapeInsights(
    insightsBody(
      series('page_follows', 'day', [
        [end('2026-07-01'), 100],
        [end('2026-07-02'), 105],
      ]),
      series('page_daily_follows', 'day', [
        [end('2026-07-01'), 4],
        [end('2026-07-02'), 4],
      ]),
      series('page_daily_unfollows_unique', 'day', [
        [end('2026-07-01'), 1],
        [end('2026-07-02'), 1],
      ]),
    ),
  );
  const followers = deriveFollowerReconciliation(out.metrics);
  assert.ok(followers);
  assert.equal(followers.unfollowsMetric, 'page_daily_unfollows_unique');
  assert.equal(followers.unfollows, 2);
  assert.equal(followers.netFlow, 6);
  assert.equal(followers.discrepancy, -1);
  assert.equal(followers.consistent, false);
  assert.match(followers.note, /does NOT reconcile/);

  const unrelated = reshapeInsights(
    insightsBody(series('page_media_view', 'day', days(2, 1))),
  );
  assert.equal(deriveFollowerReconciliation(unrelated.metrics), undefined);
});
