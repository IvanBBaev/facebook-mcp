// The `insights` tool package (task V02) — Page-, post- and Reel-level Graph
// insights, reshaped into a compact, flat, model-readable row shape.
//
//   * facebook_get_page_insights — `/{page-id}/insights`: a metric list over a
//     since/until window (max 90 days), as flat rows or semantics-aware summaries.
//   * facebook_post_insights — `/{post-id}/insights`: the same reshape for one
//     published post. Deprecated, removed in 1.0 (V3-D23): it is not an alias of
//     facebook_get_posts_insights, because that tool takes `post_ids`.
//   * facebook_get_reel_insights — `/{video-id}/video_insights`: the same reshape
//     for one Reel (G-TOOL-2).
//
// Every result carries `stable` beside the Graph-named metrics: the same figures
// under keys this server owns (V3-D10, docs/insights-schema.md).
//
// All three tools are READ-ONLY — `readOnlyHint:true` ⇔ no `writeTier`, the
// quadruple doc 06 "Package `insights`" pins (RO true / D false / I true /
// OW true) — so this package never touches the write gate.
//
// Division of labour with `../api/insights.js` follows the layer rule
// (core ← api ← mcp ← tools): the api module owns the Graph call, the RESHAPE
// CONTRACT (flat rows + one summary per metric), the row cap, the 90-day window
// check, the metric rename/deprecation table and the honesty notes; this module
// owns the zod schemas, the model-facing prose and the result shaping. Nothing
// is re-derived here, and no date/metric validation is duplicated (the one date
// rule added here — a window starting after tomorrow — is one the api module
// does not make; see `assertWindowHasPast`) — a malformed
// `since` produces the api module's one actionable message, not a zod issue and
// an api message that disagree with each other.
//
// Reels get their OWN tool rather than ID-sniffing inside `post_insights`
// (G-TOOL-2, the routing decision doc 10 left open). Three reasons, all of them
// about not surprising the caller: the ID space is different (a bare video ID,
// not a `{page-id}_{post-id}` composite), the metric vocabularies are disjoint,
// and a tool that silently reads a different edge than the one its name promises
// is exactly the behaviour this server avoids elsewhere. The post tool keeps
// saying where Reel metrics live, because a Reel ID on the post edge answers
// with empty series — and an empty series is what a model reads as "no
// engagement" (CC-INS-6).
//
// Not verified live yet: like every other tool here, the Reel path is exercised
// against fixtures only until the 1.0 verification pass runs it against a real
// Page (doc 10 §1). The metric names in the description are therefore examples
// from Meta's reference, not a whitelist — the api module passes unknown names
// straight through and reports the ones Graph never mentions.

import { z } from 'zod';

import type {
  PackageSpec,
  ToolAnnotations,
  ToolContext,
  ToolResult,
} from '../core/index.js';
import {
  INSIGHTS_CONTRACT_VERSION,
  INSIGHTS_MAX_ROWS,
  INSIGHTS_MAX_WINDOW_DAYS,
  InsightsArgumentError,
  fetchInsights,
  type InsightsScope,
} from '../api/insights.js';
import { toStableInsights } from '../api/insights-schema.js';
import {
  defineTool,
  exportOutputArg,
  readResultSchema,
  type ExportOutput,
} from '../mcp/index.js';
import { exportInsights, withoutRows } from './insights-export.js';
import { reportArgumentErrors, stableSchema } from './insights-shared.js';
import { createPageReportTool, createPostsInsightsTool } from './report.js';
import { profileArg, shapeFor, videoIdArg } from './shared.js';

// ---------------------------------------------------------------------------
// Shared annotation quadruple — both insights tools are read-only (doc 06).
// ---------------------------------------------------------------------------

/**
 * The MCP annotation quadruple shared by both `insights` tools: read-only,
 * non-destructive, idempotent, open-world (both read a live external system).
 * `readOnlyHint:true` ⇔ `writeTier` absent, which `defineTool` enforces.
 */
const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

// ---------------------------------------------------------------------------
// Input fields
// ---------------------------------------------------------------------------

/**
 * Metric names Graph accepts on the insights edge, as a closed vocabulary. This
 * IS a whitelist — unlike the metric list, `period` is a small fixed set Graph
 * has not extended in years, and an invented value ("daily", "monthly") is a
 * far more likely model error than a genuinely new period.
 */
const INSIGHTS_PERIODS = [
  'day',
  'week',
  'days_28',
  'month',
  'lifetime',
  'total_over_range',
] as const;

/**
 * Cap on metric names per call. Graph fails the WHOLE call over one invalid
 * name (the api module re-reads the rest only when Graph names the rejected
 * entry), so a huge list is also a huge blast radius; a bounded list keeps the
 * result inside the char budget and keeps isolation cheap.
 */
const MAX_METRICS = 20;

/** Rejection for a comma-packed metric entry (see {@link metricsArg}). */
const PACKED_METRIC_MESSAGE =
  'Pass one metric name per array entry, e.g. ["page_media_view","page_follows"], not a comma-separated string: a packed entry skips the renamed-metric check (one dead name then fails the whole Graph call) and cannot be matched against the metrics Graph returns.';

/**
 * Metric names to read. Trimmed and lower-cased before anything else looks at
 * them: Graph's metric names are lower-case snake_case, so a stray "Page_Fans "
 * would otherwise miss the rename table AND be reported as an unknown metric
 * after Graph echoed the canonical name back.
 */
const metricsArg = z
  .array(
    z
      .string()
      .trim()
      .toLowerCase()
      .min(1)
      // The api module joins the list with commas for the wire, so a comma
      // inside one entry is several names the rename table, the cap and the
      // returned-name check each see as one — the reply would carry the rows
      // next to a note calling the (packed) name invalid. A per-element regex,
      // not a refine, so the JSON schema states the rule too.
      .regex(/^[^,]+$/, PACKED_METRIC_MESSAGE),
  )
  .min(1)
  .max(MAX_METRICS)
  .describe(
    `Graph metric names, 1-${String(MAX_METRICS)} per call, e.g. ["page_media_view","page_follows"]: page_* on the Page, post_* on a post or Reel. Names Meta renamed (such as "page_impressions" or "page_fans") are dropped and answered with their replacement. One invalid name can fail the WHOLE call: a name Graph identifies is dropped and listed in rejectedMetrics; otherwise request a suspect name alone.`,
  );

const periodArg = z
  .enum(INSIGHTS_PERIODS)
  .optional()
  .describe(
    'Aggregation window Graph applies per data point. "day" is a daily series (the Page default); "lifetime" is one cumulative value per metric (the post default); "week"/"days_28" are rolling windows; "month" is calendar-monthly; "total_over_range" collapses since..until into a single value. Not every metric supports every period — a metric queried with an unsupported period comes back empty, which the notes call out.',
  );

const sinceArg = z
  .string()
  .min(1)
  .optional()
  .describe(
    `Inclusive start boundary as a calendar date "YYYY-MM-DD". The range is [since, until); Page period=day boundaries are Pacific Time (America/Los_Angeles), post and Reel boundaries UTC. Omitted ⇒ Graph's own default window. The since..until boundary span may not exceed ${String(INSIGHTS_MAX_WINDOW_DAYS)} days per call (checked before the request); read longer histories in slices.`,
  );

const untilArg = z
  .string()
  .min(1)
  .optional()
  .describe(
    'EXCLUSIVE end boundary as a calendar date "YYYY-MM-DD": for Page period=day, until=2026-08-30 includes the 2026-08-29 Pacific day but not 2026-08-30, and since = until is refused as an empty window. Each returned `date` is Graph\'s exclusive end boundary of its period, so a window reaching today ends in a partial, still-being-computed bucket. Omitted ⇒ today (Pacific Time for a Page, UTC otherwise).',
  );

const aggregateArg = z
  .boolean()
  .optional()
  .describe(
    'True ⇒ per-metric summaries only, NO per-point rows. A summary has `kind`, `aggregation` and, only when one scalar is safe, `value`: flows are summed, gauges, rolling windows and lifetime counters take the latest value, unique audiences and breakdowns get aggregation "none". Use it for wide windows or many metrics.',
  );

const maxRowsArg = z
  .number()
  .int()
  .min(1)
  .max(INSIGHTS_MAX_ROWS)
  .optional()
  .describe(
    `Lower the per-point row cap for this call (1-${String(INSIGHTS_MAX_ROWS)}; the default and the ceiling are both ${String(INSIGHTS_MAX_ROWS)} — this argument can only shrink it). Rows past the cap are dropped and the result reports how many; prefer aggregate:true over a tiny cap when you only need per-metric summaries.`,
  );

/**
 * Post IDs are `{page-id}_{post-id}`; a permalink URL is the classic mistake.
 *
 * Digits only, optionally joined by one `_`. This is PATH CONTAINMENT, not
 * cosmetics: the ID is interpolated into `/{objectId}/insights`, so a Page
 * username (`mybrandpage`) would resolve to the PAGE's insights edge, and a
 * dot segment (`..`) would be normalized by the WHATWG URL parser into a path
 * outside the pinned API version. Every post ID Graph issues is numeric, so no
 * real ID is refused. A bare number passes the shape and is refused just below
 * with its own message.
 */
const POST_ID_SHAPE = /^\d+(?:_\d+)?$/;

/**
 * A bare number is never a Page post on `/{id}/insights`: it is the un-prefixed
 * half of a composite ID, or a video / photo object ID. Graph answers it with a
 * generic "Unsupported get request" (code 100) or an empty series that says
 * nothing about the shape, so it is refused here — the mirror of the Reel tool
 * refusing a composite (`VIDEO_ID_SHAPE` in `./shared.js`).
 */
const BARE_NUMERIC_ID = /^\d+$/;

const BARE_POST_ID_MESSAGE =
  'Expected the composite "{page-id}_{post-id}" post ID (e.g. "111222333_999"), not a bare number: a bare number is a video or photo ID, or the post half without its Page prefix, and does not resolve on /insights. Pass the `id` facebook_list_posts / facebook_get_post return verbatim; for a Reel or video use facebook_get_reel_insights with its video ID.';

const postIdArg = z
  .string()
  .trim()
  .min(1)
  .regex(
    POST_ID_SHAPE,
    'Expected a numeric post ID such as "111222333_999", not a Page username, a URL, a permalink or a query string. Get the ID from facebook_list_posts or facebook_get_post.',
  )
  .refine((id) => !BARE_NUMERIC_ID.test(id), BARE_POST_ID_MESSAGE)
  .describe(
    'The published post to read, as Graph\'s "{page-id}_{post-id}" ID (as returned by facebook_list_posts / facebook_get_post). Permalink URLs and bare numeric IDs are rejected before any request — a bare number is a video/photo ID (see facebook_get_reel_insights), not a post. The post must belong to the resolved Page, whose token authorizes the read.',
  );

/**
 * The Reel id argument. The SHAPE and the rejection wording come from
 * `./shared.js` so that every video edge in the server — this one and
 * `facebook_get_video_status` — refuses exactly the same ids for exactly the
 * same stated reason; only the prose below is specific to `/video_insights`.
 */
const reelVideoIdArg = videoIdArg({
  hint: 'List existing Reels with facebook_list_reels (each item `id` is the video id); facebook_create_reel returns it as `videoId`; facebook_list_posts does NOT list Reels at all, so there is no post ID to convert.',
  description:
    'The Reel to read, as its VIDEO id — the item `id` from facebook_list_reels, or the `videoId` returned by facebook_create_reel (also echoed by facebook_get_video_status). A "{page-id}_{post-id}" value is a post, not a video, and does not resolve on the /video_insights edge. The Reel must belong to the resolved Page, whose token authorizes the read.',
});

/** The fields all three tools share, spread into each tool's own `z.object`. */
const insightsArgs = {
  profile: profileArg,
  metrics: metricsArg,
  period: periodArg,
  since: sinceArg,
  until: untilArg,
  aggregate: aggregateArg,
  max_rows: maxRowsArg,
  output: exportOutputArg,
} as const;

/**
 * The same arguments for the deprecated post tool. The long explanations are not
 * repeated: the text of a tool that goes away in 1.0 is not worth its bytes.
 */
const postInsightsArgs = {
  ...insightsArgs,
  metrics: metricsArg.describe('Graph post metric names (post_*), one per entry.'),
  period: periodArg.describe('As in facebook_get_page_insights; default "lifetime".'),
  aggregate: aggregateArg.describe('True ⇒ per-metric summaries only, no rows.'),
  max_rows: maxRowsArg.describe('Lower the row cap for this call.'),
} as const;

/** The declared part of a Page or Reel result; everything else in it stays open. */
const insightsResultSchema = readResultSchema({ stable: stableSchema });

// ---------------------------------------------------------------------------
// Shared handler
// ---------------------------------------------------------------------------

/**
 * The parsed input both handlers consume. Optional members are written
 * `T | undefined` rather than a bare `?:` because `exactOptionalPropertyTypes`
 * makes zod's inferred `{ x?: T | undefined }` incompatible with `{ x?: T }`.
 */
interface InsightsInput {
  readonly profile?: string | undefined;
  readonly metrics: readonly string[];
  readonly period?: string | undefined;
  readonly since?: string | undefined;
  readonly until?: string | undefined;
  readonly aggregate?: boolean | undefined;
  readonly max_rows?: number | undefined;
  readonly output?: ExportOutput | undefined;
}

/**
 * The result key each scope reports its object under. A Reel is addressed by a
 * VIDEO id, not a post ID, and echoing it as `postId` would hand the model back
 * the very confusion the input schema just refused.
 */
const OBJECT_KEY: Readonly<Record<InsightsScope, 'pageId' | 'postId' | 'videoId'>> = {
  page: 'pageId',
  post: 'postId',
  reel: 'videoId',
};

/** A `{page-id}_{post-id}` composite whose halves are both numeric. */
const NUMERIC_COMPOSITE = /^(\d+)_\d+$/;

/**
 * Refuse a post whose composite ID names a different Page than the one the
 * profile resolved to. The read runs with the RESOLVED Page's token, which
 * cannot read another Page's post: Graph answers with a generic permission or
 * "object does not exist" error that never says the profile is the problem, so
 * the model is sent to re-check permissions instead of switching `profile`.
 * Only a fully numeric composite against a numeric Page ID is compared — any
 * other shape is left for Graph to judge rather than refused on a guess.
 */
function assertPostOnResolvedPage(postId: string, pageId: string): void {
  const postPageId = NUMERIC_COMPOSITE.exec(postId)?.[1];
  if (postPageId === undefined || !/^\d+$/.test(pageId) || postPageId === pageId) return;
  throw new InsightsArgumentError(
    'post_id',
    `Post "${postId}" belongs to Page ${postPageId}, but the resolved Page is ${pageId}; its token cannot read another Page's post insights. Pass \`profile\` for Page ${postPageId} (a configured profile key or the raw Page ID — facebook_list_pages lists the Pages this token manages), or pass a post ID of Page ${pageId}.`,
  );
}

const MS_PER_DAY = 86_400_000;

/** `YYYY-MM-DD` — the only date form the api module accepts for `since`. */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Refuse a window that starts after tomorrow (UTC) — before any request.
 *
 * Graph does not reject such a window: it answers with empty series, and an
 * all-empty result is exactly what the api module's notes explain as the
 * eligibility floor, publish lag or a missing permission. For days that have
 * not happened yet every one of those explanations is false, and the model is
 * sent to check follower counts and token scopes over a typo in the year.
 *
 * The api module's window check does not catch it: a lone `since` is measured
 * against today there, but an explicit future `until` makes the window
 * well-ordered and inside the cap. Tomorrow (UTC) is still allowed because the
 * dates are read in the Page's timezone, which can be up to 14 hours ahead of
 * UTC — "tomorrow" there may already be today. A malformed or impossible date
 * is left alone so the api module's one validation message reports it.
 */
function assertWindowHasPast(since: string | undefined, nowMs: number): void {
  if (since === undefined || !DATE_ONLY.test(since)) return;
  const sinceMs = Date.parse(`${since}T00:00:00Z`);
  if (Number.isNaN(sinceMs) || new Date(sinceMs).toISOString().slice(0, 10) !== since) {
    return;
  }
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const tomorrowMs = Date.parse(`${today}T00:00:00Z`) + MS_PER_DAY;
  if (sinceMs <= tomorrowMs) return;
  const message = `Invalid window: \`since\` (${since}) is in the future — today is ${today} (UTC), so no day in the window has happened yet and Graph would answer with empty series that read like an ineligible Page or zero engagement. Pass a \`since\` on or before today.`;
  throw new InsightsArgumentError('since', message);
}

/**
 * Resolve the Page, read the insights edge and shape the reshaped result.
 *
 * `objectId` selects the object: absent ⇒ the resolved Page itself, present ⇒
 * that post or Reel — the Page token still authorizes the read either way (C1),
 * which is why the post and Reel tools resolve a profile too. Errors (an
 * over-wide window, a Graph metric rejection) propagate: the server maps them
 * through the F06 matrix into a redacted error result, so swallowing them here
 * would only hide the actionable text the api module worked to produce.
 *
 * With `output` (v2 insights F5) the call runs in aggregate mode and ALSO asks
 * for the uncapped series; that series goes to the file, never inline, and the
 * result carries the file's receipt as `export` instead of `rows`.
 */
async function readInsights(
  ctx: ToolContext,
  input: InsightsInput,
  scope: InsightsScope,
  objectId?: string,
): Promise<ToolResult> {
  // Before the Page is resolved: a window with no past day in it needs no
  // token, and no request should be spent on it.
  assertWindowHasPast(input.since, ctx.clock.now());
  const resolved = await ctx.pages.resolvePage(input.profile);
  if (scope === 'post' && objectId !== undefined) {
    assertPostOnResolvedPage(objectId, resolved.pageId);
  }
  const result = await fetchInsights(ctx.fbRequest, {
    scope,
    objectId: objectId ?? resolved.pageId,
    metrics: input.metrics,
    ...(input.period !== undefined ? { period: input.period } : {}),
    ...(input.since !== undefined ? { since: input.since } : {}),
    ...(input.until !== undefined ? { until: input.until } : {}),
    ...(input.output !== undefined
      ? { aggregate: true, exportRows: true }
      : {
          ...(input.aggregate !== undefined ? { aggregate: input.aggregate } : {}),
          ...(input.max_rows !== undefined ? { maxRows: input.max_rows } : {}),
        }),
    token: resolved.token,
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    // The injected clock, never Date.now(): the freshness note and the span of
    // a lone `since` both depend on "now" and must stay testable.
    nowMs: ctx.clock.now(),
  });
  const stable = toStableInsights(scope, result);
  const object = objectId !== undefined ? { [OBJECT_KEY[scope]]: objectId } : undefined;
  if (input.output === undefined) {
    return shapeFor(ctx, {
      profile: input.profile ?? null,
      pageId: resolved.pageId,
      ...object,
      contractVersion: INSIGHTS_CONTRACT_VERSION,
      stable,
      ...result,
    });
  }
  const receipt = await exportInsights(
    ctx,
    input.output,
    {
      contractVersion: INSIGHTS_CONTRACT_VERSION,
      scope,
      pageId: resolved.pageId,
      ...(object !== undefined ? { object } : {}),
    },
    result,
  );
  return shapeFor(ctx, {
    profile: input.profile ?? null,
    pageId: resolved.pageId,
    ...object,
    contractVersion: INSIGHTS_CONTRACT_VERSION,
    stable,
    ...withoutRows(result),
    // The cap never applied to the file: every point Graph returned is in it.
    truncated: false,
    export: receipt,
  });
}

// ---------------------------------------------------------------------------
// Package factory
// ---------------------------------------------------------------------------

/**
 * Build the `insights` package: five read-only tools, on by default (doc 06 —
 * `insights` is part of the default profile expansion).
 */
export function createInsightsPackage(): PackageSpec {
  // No tool in this package declares `logFields`, for a structural reason
  // rather than squeamishness: the argument that identifies an insights call is
  // `metrics`, and the log projection can only render an array as "[array]"
  // (see the bootstrap's field projection). A line carrying a period and a date
  // window with no subject is not evidence, and these reads touch neither
  // visitor-authored content nor money — so silence is the honest posture.
  const pageInsights = defineTool({
    name: 'facebook_get_page_insights',
    aliases: ['facebook_page_insights'],
    title: 'Page Insights',
    description:
      'Read Graph insights for one Page in a compact flat shape: one row per ' +
      'metric per data point ({metric, date, value}, plus `breakdown` for ' +
      'by-action-type metrics) and one semantics-aware summary per metric: ' +
      '`value` is the one scalar to quote and `aggregation` says how it was ' +
      'derived (`total` removed; read `value` and `aggregation`). Follower ' +
      'stock is never summed, rolling windows are not double-counted, and ' +
      'unique or unknown multi-point metrics are left unaggregated rather than ' +
      'guessed; `derived.followers` reconciles page_follows with daily follows ' +
      'minus unfollows. `stable` repeats the values under keys that keep their ' +
      'name when Meta renames a metric (views, viewers, followers, ...), each ' +
      'with `source_metric` and `status` (ok, empty, removed); compare periods ' +
      'by those keys. `unverified`: mapped from the Meta docs, not checked ' +
      'live. Set aggregate:true to omit rows, or output:{format} to ' +
      'write the full uncapped series to a CSV/JSON file in FB_EXPORT_DIR and ' +
      'get only its path and the summaries back. The window is ' +
      '[since, until) in Pacific Time, ' +
      `at most ${String(INSIGHTS_MAX_WINDOW_DAYS)} days per call. ` +
      'Metric names renamed by the 2024-09 / 2025-11 / 2026-06 waves are answered ' +
      'with their replacement instead of a Graph error, and a metric Graph ' +
      'accepts but has no data for is reported separately from a name Graph does ' +
      'not know. Empty series usually mean the eligibility floor (a Page under ' +
      '100 followers) or a token missing read_insights + the ANALYZE Page task — ' +
      'not zero engagement; the result says which. Reel metrics are NOT available ' +
      'here: they live on /{video-id}/video_insights — use facebook_get_reel_insights ' +
      'for those.',
    inputSchema: z.object(insightsArgs),
    outputSchema: insightsResultSchema,
    annotations: READ_ONLY,
    handler: async (input, ctx) =>
      reportArgumentErrors(() => readInsights(ctx, input, 'page')),
  });

  const postInsights = defineTool({
    name: 'facebook_post_insights',
    title: 'Post Insights',
    description:
      'Deprecated, removed in 1.0: use facebook_get_posts_insights with ' +
      'post_ids:[id]. Read Graph insights for one published post in the shape of ' +
      'facebook_get_page_insights; the default period is "lifetime". Post metrics ' +
      'lag minutes to hours after publishing, so an empty series is not zero. ' +
      'Reel metrics are NOT reachable here (a Reel ID returns empty series): they ' +
      'live on /{video-id}/video_insights, so use facebook_get_reel_insights with ' +
      'the VIDEO id.',
    inputSchema: z.object({ ...postInsightsArgs, post_id: postIdArg }),
    annotations: READ_ONLY,
    handler: async (input, ctx) =>
      reportArgumentErrors(() => readInsights(ctx, input, 'post', input.post_id)),
  });

  const reelInsights = defineTool({
    name: 'facebook_get_reel_insights',
    aliases: ['facebook_reel_insights'],
    title: 'Reel Insights',
    description:
      'Read Graph insights for one Reel from /{video-id}/video_insights — the ' +
      'edge Reel metrics actually live on, which the post insights tools cannot ' +
      'reach. Takes the VIDEO id (digits only, as listed by facebook_list_reels ' +
      'or returned by facebook_create_reel), NOT a "{page-id}_{post-id}" post ID. Same compact ' +
      'shape as the other insights tools: flat rows plus one semantics-aware ' +
      'summary per metric (`total` removed; read `value` and `aggregation`), ' +
      'or summaries only with aggregate:true (output:{format} writes every row to ' +
      'a CSV/JSON file instead). `stable` repeats the values under keys that keep ' +
      'their name when Meta renames a metric. The default period is "lifetime", ' +
      'because plays and watch time are cumulative counters rather than a daily ' +
      'series. Metric names are their own vocabulary — page/post names do not ' +
      "transfer — and Meta's reference lists blue_reels_play_count, " +
      'post_video_avg_time_watched, post_video_view_time, ' +
      'post_video_likes_by_reaction_type and post_video_social_actions among ' +
      'others; they are examples, not a whitelist, so a name Graph never mentions ' +
      'is reported as unavailable rather than silently dropped. Empty series ' +
      'usually mean the wrong ID, a Reel that is not PUBLISHED yet, or the usual ' +
      'insights lag — the result says which to check.',
    inputSchema: z.object({ ...insightsArgs, video_id: reelVideoIdArg }),
    outputSchema: insightsResultSchema,
    annotations: READ_ONLY,
    handler: async (input, ctx) =>
      reportArgumentErrors(() => readInsights(ctx, input, 'reel', input.video_id)),
  });

  return {
    name: 'insights',
    title: 'Insights',
    description:
      'Page, post and Reel insights: compact reshaped metric series, ' +
      'semantics-aware summaries, a one-call Page report, a posts comparison ' +
      'table and post-2025 ' +
      'metric-rename guidance (read-only).',
    tools: [
      pageInsights,
      postInsights,
      reelInsights,
      createPageReportTool(),
      createPostsInsightsTool(),
    ],
    enabledByDefault: true,
  };
}
