// facebook_get_page_report (v2 insights F2) — the one-call Page report in the
// `insights` package. The api module (`../api/page-report.js`) owns every read,
// the derivations and the failure isolation; this module owns the schema, the
// model-facing prose and the result shaping.
//
// The cross-field window rules (custom ⇒ since + until; preset ⇒ neither) are
// checked by `resolveReportWindow`, not by a zod refine: the input stays a plain
// object schema, and the error text is the api module's single actionable one.

import { z } from 'zod';

import type { ToolAnnotations, ToolSpec } from '../core/index.js';
import { INSIGHTS_CONTRACT_VERSION, InsightsArgumentError } from '../api/insights.js';
import {
  DEFAULT_POSTS_INSIGHTS_METRICS,
  POSTS_INSIGHTS_MAX,
  POSTS_INSIGHTS_MAX_METRICS,
  fetchPostsInsights,
  latestPostTargets,
  type PostTarget,
} from '../api/insights-batch.js';
import {
  DEFAULT_REPORT_WINDOW,
  DEFAULT_TOP_POSTS,
  MAX_TOP_POSTS,
  REPORT_WINDOWS,
  TOP_POST_RANKINGS,
  buildPageReport,
  resolveReportWindow,
} from '../api/page-report.js';
import { defineTool, exportOutputArg, readResultSchema } from '../mcp/index.js';
import { exportPostsInsights } from './insights-export.js';
import {
  reportArgumentErrors,
  stableSchema,
  stableTableSchema,
  stableValuesSchema,
  windowSchema,
} from './insights-shared.js';
import { profileArg, shapeFor } from './shared.js';

const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const pageReportArgs = {
  profile: profileArg,
  window: z
    .enum(REPORT_WINDOWS)
    .default(DEFAULT_REPORT_WINDOW)
    .describe(
      'Preset windows end at today 00:00 Pacific (exclusive), so the partial current day is excluded. "custom" needs since + until.',
    ),
  since: z
    .string()
    .regex(DATE_RE, 'Use YYYY-MM-DD.')
    .optional()
    .describe('Only with window "custom" (required there). Inclusive, YYYY-MM-DD.'),
  until: z
    .string()
    .regex(DATE_RE, 'Use YYYY-MM-DD.')
    .optional()
    .describe(
      'Only with window "custom" (required there). Exclusive, YYYY-MM-DD; span ≤ 90 days.',
    ),
  compare: z
    .boolean()
    .default(true)
    .describe('Also read the immediately preceding window of equal length.'),
  top_posts: z
    .number()
    .int()
    .min(0)
    .max(MAX_TOP_POSTS)
    .default(DEFAULT_TOP_POSTS)
    .describe('How many top posts to list (0 skips the post scan).'),
  top_by: z
    .enum(TOP_POST_RANKINGS)
    .default('engagement')
    .describe('engagement = reactions + comments + shares.'),
};

/**
 * The figures are typed once, as `stable`; the older named sections (`views`, `reach`,
 * `followers`, ...) and `topPosts` are in the result undeclared, for their size.
 */
const pageReportSchema = readResultSchema({
  window: windowSchema,
  stable: stableSchema,
  eligible: z.boolean(),
});

/** Build the facebook_get_page_report tool (added to the `insights` package). */
export function createPageReportTool(): ToolSpec {
  return defineTool({
    name: 'facebook_get_page_report',
    title: 'Page Report',
    description:
      'One-call Page performance report over a window (default last 28 days, ' +
      '[since, until) in Pacific Time) compared with the preceding window of ' +
      'equal length: followers (stock change reconciled with daily follows − ' +
      'unfollows), reach, views, engagement and Page views, each with its ' +
      'derivation (`method`) and a period-over-period `delta` ({abs, pct}; pct ' +
      'null when the previous value is 0), plus the top posts published in the ' +
      'window with lifetime post insights. Reach is a unique audience read from ' +
      "Meta's rolling 7- or 28-day window — other spans report reach as " +
      'unavailable instead of summing daily uniques. `eligible:false` means ' +
      'every insights metric came back empty (usually a Page under 100 ' +
      'followers or a token without read_insights), not zero activity. For raw ' +
      'series use facebook_get_page_insights.',
    inputSchema: z.object(pageReportArgs),
    outputSchema: pageReportSchema,
    annotations: READ_ONLY,
    handler: async (input, ctx) =>
      reportArgumentErrors(async () => {
        // Before the Page is resolved: a bad window needs no token.
        const nowMs = ctx.clock.now();
        const window = resolveReportWindow({
          window: input.window,
          ...(input.since !== undefined ? { since: input.since } : {}),
          ...(input.until !== undefined ? { until: input.until } : {}),
          nowMs,
        });
        const resolved = await ctx.pages.resolvePage(input.profile);
        const report = await buildPageReport(ctx.fbRequest, {
          pageId: resolved.pageId,
          token: resolved.token,
          window,
          compare: input.compare,
          topPosts: input.top_posts,
          topBy: input.top_by,
          nowMs,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        return shapeFor(ctx, {
          profile: input.profile ?? null,
          pageId: resolved.pageId,
          contractVersion: INSIGHTS_CONTRACT_VERSION,
          ...report,
        });
      }),
  });
}

const postsInsightsArgs = {
  profile: profileArg,
  post_ids: z
    .array(z.string().regex(/^\d+_\d+$/, 'Use a {page-id}_{post-id} post ID.'))
    .min(1)
    .max(POSTS_INSIGHTS_MAX)
    .optional()
    .describe(
      `Post IDs ({page-id}_{post-id}) to compare, 1-${String(POSTS_INSIGHTS_MAX)}. Exactly one of post_ids or latest.`,
    ),
  latest: z
    .number()
    .int()
    .min(1)
    .max(POSTS_INSIGHTS_MAX)
    .optional()
    .describe('Instead of post_ids: the N most recent published posts.'),
  metrics: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .min(1)
        .regex(/^[^,]+$/, 'Pass one metric name per array entry.'),
    )
    .min(1)
    .max(POSTS_INSIGHTS_MAX_METRICS)
    .default([...DEFAULT_POSTS_INSIGHTS_METRICS])
    .describe(
      'Lifetime post metric names (the table columns). Vetted once, on the first post: a dead or rejected name is dropped for the rest.',
    ),
  output: exportOutputArg,
};

function exactlyOneSourceError(): InsightsArgumentError {
  return new InsightsArgumentError(
    'post_ids',
    'Pass exactly one of `post_ids` (the posts to compare) or `latest` (the N most recent published posts).',
  );
}

const postsInsightsSchema = readResultSchema({
  posts: z.array(
    z.looseObject({ postId: z.string(), stable: stableValuesSchema.optional() }),
  ),
  stable: stableTableSchema,
});

/** Build the facebook_get_posts_insights tool (added to the `insights` package). */
export function createPostsInsightsTool(): ToolSpec {
  return defineTool({
    name: 'facebook_get_posts_insights',
    title: 'Posts Insights',
    description:
      'Lifetime insights for several posts in one call, as a compact table: one ' +
      'row per post with `values` (one scalar per metric) and unaggregated ' +
      '`breakdowns` (e.g. reactions by type), plus `stable`: the values under keys ' +
      'that keep their name when Meta renames a metric. Pass `post_ids` or `latest` (the N ' +
      'most recent published posts). Defaults to views, unique viewers, clicks ' +
      'and reactions by type. A post Graph refuses, or one on another Page, gets ' +
      'a row `error` instead of failing the call. output:{format} writes the ' +
      'table to a CSV (one line per post × metric) or JSON file in ' +
      'FB_EXPORT_DIR and returns its path instead of the rows.',
    inputSchema: z.object(postsInsightsArgs),
    outputSchema: postsInsightsSchema,
    annotations: READ_ONLY,
    handler: async (input, ctx) =>
      reportArgumentErrors(async () => {
        // Before the Page is resolved: a malformed request needs no token.
        if ((input.post_ids === undefined) === (input.latest === undefined)) {
          throw exactlyOneSourceError();
        }
        const resolved = await ctx.pages.resolvePage(input.profile);
        const signal = ctx.signal !== undefined ? { signal: ctx.signal } : {};
        const posts: PostTarget[] =
          input.post_ids !== undefined
            ? [...new Set(input.post_ids)].map((postId) => ({ postId }))
            : await latestPostTargets(ctx.fbRequest, {
                pageId: resolved.pageId,
                token: resolved.token,
                limit: input.latest as number,
                ...signal,
              });
        if (posts.length === 0) {
          return shapeFor(ctx, {
            profile: input.profile ?? null,
            pageId: resolved.pageId,
            contractVersion: INSIGHTS_CONTRACT_VERSION,
            period: 'lifetime',
            columns: [],
            posts: [],
            notes: ['The Page has no published posts.'],
          });
        }
        const table = await fetchPostsInsights(ctx.fbRequest, {
          pageId: resolved.pageId,
          token: resolved.token,
          posts,
          metrics: input.metrics,
          nowMs: ctx.clock.now(),
          ...signal,
        });
        if (input.output === undefined) {
          return shapeFor(ctx, {
            profile: input.profile ?? null,
            pageId: resolved.pageId,
            contractVersion: INSIGHTS_CONTRACT_VERSION,
            ...table,
          });
        }
        const receipt = await exportPostsInsights(
          ctx,
          input.output,
          { contractVersion: INSIGHTS_CONTRACT_VERSION, pageId: resolved.pageId },
          table,
        );
        const { posts: rows, ...summary } = table;
        return shapeFor(ctx, {
          profile: input.profile ?? null,
          pageId: resolved.pageId,
          contractVersion: INSIGHTS_CONTRACT_VERSION,
          ...summary,
          postCount: rows.length,
          postErrors: rows.filter((row) => row.error !== undefined).length,
          export: receipt,
        });
      }),
  });
}
