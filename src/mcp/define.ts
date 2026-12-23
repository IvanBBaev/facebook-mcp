// Generic, type-safe tool-authoring wrapper (task F11, C5).
//
// `defineTool` is the single authoring entry point every tool package uses. It
// infers the handler's input type from a Zod object schema, forces the schema to
// `.strict()` (unknown keys are rejected — doc 06 "cross-cutting behaviors"),
// parses the raw input BEFORE the user handler runs, and requires the full MCP
// annotation quadruple explicitly so a partial object can never silently
// misreport intent (the spec defaults `destructiveHint:true`/`idempotentHint:
// false` when annotations are present — doc 06 §top). The result is a
// heterogeneous, non-generic {@link ToolSpec} that lives in a plain `ToolSpec[]`.
//
// Zod RUNTIME usage is deliberately quarantined to this file and `aliases.ts`
// (Arch nit): `registry.ts` and `packages.ts` only ever see `ZodTypeAny` as a type.

import { z } from 'zod';

import type {
  ToolAnnotations,
  ToolContext,
  ToolHandler,
  ToolResult,
  ToolSpec,
  WriteTier,
} from '../core/index.js';
import {
  advertiseArgumentAliases,
  assertArgumentAliases,
  assertToolAliases,
  canonicalInput,
  type ArgumentAliases,
} from './aliases.js';
import { mirrorStructured } from './result.js';
import { bindDeclaredTier, type WriteGate } from './write-mode.js';

/**
 * Authoring shape accepted by {@link defineTool}. Generic over the input schema
 * so `handler` receives the parsed, typed value (`z.infer<Schema>`) rather than
 * `unknown`. `annotations` is the frozen {@link ToolAnnotations} quadruple, so
 * omitting a hint is a compile error. `writeTier` absent ⇒ the tool is read-only
 * (matching {@link ToolSpec.writeTier} semantics) and MUST agree with
 * `annotations.readOnlyHint`.
 */
export interface ToolDefinition<Schema extends z.ZodObject> {
  /** `facebook_<verb>_<noun>`. */
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  /** Zod object schema; every field `.describe()`d by the author. */
  readonly inputSchema: Schema;
  /**
   * Shape of a SUCCESS result: {@link writeResultSchema}, {@link listResultSchema}
   * or {@link readResultSchema}; a plain `z.object` only for a server-owned
   * envelope that goes through `shapeEnvelope`. Declaring one is all a tool does:
   * `defineTool` adds the matching `structuredContent`. Must be an object, or
   * clients reject the whole `tools/list`.
   */
  readonly outputSchema?: z.ZodObject;
  /** The full MCP annotation quadruple — all four hints explicit (doc 06). */
  readonly annotations: ToolAnnotations;
  /**
   * Write blast-radius tier; absent ⇒ a read-only tool. Declare the WORST tier
   * any call to this tool can reach — see {@link ToolSpec.writeTier}. This is the
   * single source of truth for the tier (QA-07): the handler still hands the
   * gate a per-call tier, and `defineTool` binds the gate so a per-call tier in
   * a different gate class, or above this one, is refused before anything runs
   * (`tierWithinDeclared` in `write-mode.ts`). The value is also what the
   * generated README publishes.
   */
  readonly writeTier?: WriteTier;
  /**
   * The argument names whose values this tool may put in its per-call log line
   * (04 §"Log hygiene"). The bootstrap logs the tool name plus the values of
   * exactly these keys — redacted, and scalars only; anything else is logged as
   * a type tag. Omitting the field means the call logs NOTHING, which is the
   * right answer whenever the safe-to-log subset has not been reasoned about:
   * there is no default key set and the argument object is never logged whole.
   * When present it must name at least one argument, and every name must be a
   * current argument of `inputSchema`: a renamed argument would otherwise leave
   * the log line silently empty (ARC-10).
   */
  readonly logFields?: readonly string[];
  /**
   * Old names of this tool, kept working in 1.x (V3-D5). Each one is listed with a
   * deprecated description and runs this tool: same tier, plans and journal name.
   */
  readonly aliases?: readonly string[];
  /**
   * Old argument names, `{ old: 'current' }`, kept working in 1.x (AUX-07). They
   * are pure renames: the value is moved as it is and checked by the current
   * argument's schema. Giving both with different values is refused. The handler
   * only sees the current name.
   */
  readonly argumentAliases?: Readonly<
    Record<string, Extract<keyof NoInfer<Schema>['shape'], string>>
  >;
  /** Receives the strict-parsed, typed input plus the capability context. */
  readonly handler: (input: z.infer<Schema>, ctx: ToolContext) => Promise<ToolResult>;
}

// ---------------------------------------------------------------------------
// Output schemas (C03): the envelopes a tool can declare
//
// Each describes a result both whole and cut to FB_MAX_RESULT_CHARS (the
// overflow policy at the top of `result.ts`), so only the fields a cut always
// keeps are required. Objects are open: a new field is not a breaking change.
// They carry no descriptions, because every declaration is paid for in the
// `tools/list` budget once per tool.
//
// A schema given to `readResultSchema` / `listResultSchema` must accept what a
// cut and the redactor do: no minimum array length, and no `format`, pattern or
// enum on text that can exceed 128 characters or hold a secret. Fields inside a
// list item are never removed, only shortened.
// ---------------------------------------------------------------------------

/** What the shaper may add to any result it cut. */
const OVERFLOW_FIELDS = {
  _truncation: z.string().optional(),
  dropped: z.string().optional(),
};

/** A taint envelope (`taint()`, `taintedList()`) around `content`. */
export function taintedSchema<Content extends z.ZodTypeAny>(content: Content) {
  return z.looseObject({
    __tainted: z.literal(true),
    source: z.string(),
    warning: z.string(),
    content,
  });
}

/** The result of a read tool. Every field becomes optional: a cut may drop it. */
export function readResultSchema(shape: Readonly<Record<string, z.ZodTypeAny>>) {
  const fields = Object.entries(shape).map(([key, type]) => [key, type.optional()]);
  return z.looseObject({
    ...(Object.fromEntries(fields) as Record<string, z.ZodOptional<z.ZodTypeAny>>),
    ...OVERFLOW_FIELDS,
  });
}

/**
 * The result of a listing tool that spreads `listPaging()`: its rows (a plain
 * array, or `taintedSchema(z.array(…))`) and any other field of its own, plus
 * the paging fields. `truncated` is always there; a missing rows field means the
 * budget was too small for any row (`dropped` says so), never an empty list.
 */
export function listResultSchema(shape: Readonly<Record<string, z.ZodTypeAny>>) {
  return readResultSchema({
    ...shape,
    nextCursor: z.string(),
    notes: z.array(z.string()),
    note: z.string(),
  }).extend({ truncated: z.boolean() });
}

/**
 * The result of every tool that answers through `executeWrite`: a preview, an
 * applied or not-applied write, or a divergence. Envelope only (v2 D6): `result`
 * is untyped, so a change in Graph's answer never breaks the contract.
 */
export const writeResultSchema = z.looseObject({
  status: z.enum(['preview', 'applied', 'not_applied', 'diverged']),
  applied: z.boolean(),
  tool: z.string(),
  // Preview
  planId: z.string().optional(),
  tier: z.string().optional(),
  pageId: z.string().optional(),
  summary: z.string().optional(),
  /**
   * What the approver will be shown (SEC-03, `PlanPreview.evidence`): a list of
   * facts, or one taint envelope around it. Left open here because spelling out
   * both forms costs 640 bytes per write tool.
   */
  evidence: z.unknown().optional(),
  warnings: z.array(z.string()).optional(),
  notPerformedNotice: z.string().optional(),
  expiresAt: z.string().optional(),
  nextStep: z.string().optional(),
  // Apply
  outcome: z.enum(['applied', 'attempted', 'failed']).optional(),
  journalStatus: z.enum(['ok', 'failed']).optional(),
  diverged: z.array(z.looseObject({ field: z.string() })).optional(),
  result: z.unknown().optional(),
  ...OVERFLOW_FIELDS,
});

/**
 * An error result's JSON text (`ErrorResult`). For clients and tests: it is never
 * part of a tool's `outputSchema`, because an error carries no
 * `structuredContent`. `error` is missing only from a result cut to almost
 * nothing; `code` never is.
 */
export const errorResultSchema = z.looseObject({
  code: z.string(),
  error: z.string().optional(),
  category: z.string().optional(),
  retryable: z.boolean().optional(),
  action: z.string().optional(),
  nextTool: z.string().optional(),
  retryAfterMs: z.number().optional(),
  issues: z
    .array(
      z.looseObject({
        path: z.string(),
        problem: z.string(),
        expected: z.string().optional(),
        hint: z.string().optional(),
      }),
    )
    .optional(),
  didYouMean: z.array(z.string()).optional(),
  graphCode: z.number().optional(),
  subcode: z.number().optional(),
  type: z.string().optional(),
  httpStatus: z.number().optional(),
  fbtraceId: z.string().optional(),
  userTitle: z.string().optional(),
  userMessage: z.string().optional(),
  usage: z.record(z.string(), z.number()).optional(),
  tool: z.string().optional(),
  tier: z.string().optional(),
  ...OVERFLOW_FIELDS,
});

/**
 * Build a {@link ToolSpec} from a {@link ToolDefinition}. The returned spec:
 *
 *  - stores the `.strict()` form of `inputSchema` (unknown keys rejected), plus
 *    the names in `argumentAliases`, which are advertised but never parsed;
 *  - wraps `handler` so the raw input is parsed against that strict schema
 *    BEFORE the author's handler runs — a validation failure rejects the call
 *    and the handler never sees malformed input;
 *  - with an `outputSchema`, gives every success result its `structuredContent`
 *    (`mirrorStructured` in `result.ts`); an error stays text-only;
 *  - carries the annotation quadruple verbatim;
 *  - omits `title`/`outputSchema`/`writeTier`/`logFields` and the alias fields
 *    when absent (clean heterogeneous specs), leaving `package` unset for the
 *    registry to stamp.
 *
 * @throws Error if `name`/`description` are empty, if `writeTier` and
 *   `annotations.readOnlyHint` disagree (a write-tier tool cannot be read-only,
 *   and a read-only tool must not carry a tier), if `logFields` is present
 *   but names nothing loggable (an empty array, a blank name, or a name that is
 *   not an argument), or if an alias is blank, repeated or points nowhere.
 */
export function defineTool<Schema extends z.ZodObject>(
  def: ToolDefinition<Schema>,
): ToolSpec {
  if (def.name.trim().length === 0) {
    throw new Error('defineTool: `name` must be a non-empty string.');
  }
  if (def.description.trim().length === 0) {
    throw new Error(`defineTool(${def.name}): \`description\` must be non-empty.`);
  }

  // writeTier and readOnlyHint must agree — absent tier ⇔ read-only (ToolSpec
  // contract). This is exactly the "silent misreport" class doc 06 warns about.
  const isReadOnly = def.writeTier === undefined;
  if (def.annotations.readOnlyHint !== isReadOnly) {
    throw new Error(
      `defineTool(${def.name}): annotations.readOnlyHint=${String(
        def.annotations.readOnlyHint,
      )} disagrees with writeTier=${def.writeTier ?? 'absent'}; a read-only tool ` +
        `must have writeTier absent and a write tool must set a tier.`,
    );
  }

  const argumentNames = Object.keys(def.inputSchema.shape);

  // An allowlist that names nothing — `[]`, or entries that are all blank — is
  // the "documented control that enforces nothing" failure in miniature: the
  // spec reads as if log hygiene had been reasoned about while the dispatcher
  // logs exactly as much as it would with the field absent. Refuse it at
  // authoring time, which is module load, long before a client can connect.
  if (def.logFields !== undefined) {
    if (def.logFields.length === 0) {
      throw new Error(
        `defineTool(${def.name}): \`logFields\` must name at least one argument ` +
          `when present; omit it entirely to log nothing.`,
      );
    }
    if (def.logFields.some((field) => field.trim().length === 0)) {
      throw new Error(
        `defineTool(${def.name}): \`logFields\` must not contain a blank argument name.`,
      );
    }
    const dead = def.logFields.filter((field) => !argumentNames.includes(field));
    if (dead.length > 0) {
      throw new Error(
        `defineTool(${def.name}): \`logFields\` names ${dead.join(', ')}, which is not ` +
          `an argument of the tool (${argumentNames.join(', ')}).`,
      );
    }
  }

  const aliases = def.aliases ?? [];
  assertToolAliases(def.name, aliases);
  const argumentAliases: ArgumentAliases = def.argumentAliases ?? {};
  assertArgumentAliases(def.name, argumentAliases, argumentNames);
  const hasArgumentAliases = Object.keys(argumentAliases).length > 0;

  const strictSchema = def.inputSchema.strict();
  const declaredTier = def.writeTier;

  const handler: ToolHandler = async (input, ctx) => {
    // `.strict()` parse rejects unknown keys before the author's handler runs.
    const parsed = (await strictSchema.parseAsync(
      hasArgumentAliases ? canonicalInput(input, argumentAliases) : input,
    )) as z.infer<Schema>;
    const result = await def.handler(
      parsed,
      declaredTier === undefined ? ctx : withDeclaredTier(ctx, declaredTier),
    );
    return def.outputSchema === undefined ? result : mirrorStructured(result);
  };
  if (declaredTier !== undefined) TIER_BOUND_HANDLERS.add(handler);

  return {
    name: def.name,
    ...(def.title !== undefined ? { title: def.title } : {}),
    description: def.description,
    inputSchema: hasArgumentAliases
      ? advertiseArgumentAliases(strictSchema, argumentAliases)
      : strictSchema,
    ...(def.outputSchema !== undefined ? { outputSchema: def.outputSchema } : {}),
    annotations: def.annotations,
    ...(def.writeTier !== undefined ? { writeTier: def.writeTier } : {}),
    ...(def.logFields !== undefined ? { logFields: def.logFields } : {}),
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(hasArgumentAliases ? { argumentAliases } : {}),
    handler,
  };
}

/** The handlers `defineTool` built with a declared-tier gate (QA-07). */
const TIER_BOUND_HANDLERS = new WeakSet<ToolHandler>();

/**
 * Whether this spec's handler checks every write against its declared
 * `writeTier` — true for each write tool built by {@link defineTool}. The
 * registry-wide tier test asserts it for the whole surface, so a write tool
 * assembled by hand cannot skip the check unnoticed.
 */
export function hasDeclaredTierGate(spec: ToolSpec): boolean {
  return spec.writeTier !== undefined && TIER_BOUND_HANDLERS.has(spec.handler);
}

function isWriteGate(value: unknown): value is WriteGate {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { execute?: unknown }).execute === 'function'
  );
}

/**
 * The context a write handler runs with: the same capabilities, with the write
 * gate (attached by the bootstrap outside the `ToolContext` type) bound to the
 * declared tier and to this server's redactor. A context without a gate is passed through untouched, so the
 * handler still fails with `MissingWriteGateError` when it reaches for one.
 */
function withDeclaredTier(ctx: ToolContext, declared: WriteTier): ToolContext {
  const gate: unknown = (ctx as { readonly writeGate?: unknown }).writeGate;
  if (!isWriteGate(gate)) return ctx;
  return {
    ...ctx,
    writeGate: bindDeclaredTier(gate, declared, ctx.redactor),
  } as ToolContext;
}
