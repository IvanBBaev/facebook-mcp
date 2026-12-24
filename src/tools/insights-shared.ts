// What the five `insights` tools share: the output schemas of the parts this server
// owns, and the report of an argument the api layer refused.
//
// They are open objects, so a field left out here (`reason`, `unverified`, the period of
// an entry) is still in the result. The schemas describe the stable view (V3-D10, docs/insights-schema.md), the window
// and the report figures. The Graph-shaped parts beside them (`metrics`, `rows`,
// `values`) stay undeclared: their names are Meta's. Every byte here is paid once per
// tool in `tools/list` (V3-D20).

import { z } from 'zod';

import { InsightsArgumentError } from '../api/insights.js';

/**
 * Run a handler body; an argument refused inside it is reported as
 * `invalid_arguments`, naming the argument, like any other failed input check.
 * Without this the result would say that Facebook returned an error 100.
 */
export async function reportArgumentErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof InsightsArgumentError)) throw err;
    throw new z.ZodRealError([
      { code: 'custom', path: [err.argument], message: err.message, input: undefined },
    ]);
  }
}

const status = z.enum(['ok', 'empty', 'removed']);

const stableColumn = {
  key: z.string(),
  source_metric: z.string(),
  status,
};

/** `stable` of one object: `StableInsights`. */
export const stableSchema = z.looseObject({
  schema_version: z.number(),
  entries: z.array(z.looseObject({ ...stableColumn, value: z.number().nullable() })),
});

/** `stable` of a table of posts: `StableInsightsTable`. */
export const stableTableSchema = z.looseObject({
  schema_version: z.number(),
  columns: z.array(z.looseObject(stableColumn)),
});

/** `stable` of one row: `StableValues`. */
export const stableValuesSchema = z.record(z.string(), z.number().nullable());

/** The shared time-window echo (OD-3). */
export const windowSchema = z.looseObject({
  since: z.string().optional(),
  until: z.string().optional(),
  timezone: z.string(),
  until_inclusive: z.literal(false),
});
