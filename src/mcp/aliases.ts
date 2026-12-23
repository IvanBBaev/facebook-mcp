// Deprecated names of tools and arguments (C06, AUX-07, V3-D5 "3b + args").
//
// A rename in 1.x keeps the old name working. A tool lists its old names in
// `aliases` and the old names of its arguments in `argumentAliases`; both are
// removed in 2.0.
//
// An alias is a second way to WRITE a call, never a second tool. The registry
// resolves it to the canonical spec before anything else looks at the call, so
// the write gate, the declared tier, plans, the journal, the log line, the taint
// latch and the error text only ever see the canonical name. An argument alias is
// rewritten before the strict parse, so a handler, a plan hash and the log line
// only ever see canonical argument names.
//
// What a client pays for (OD-4). A tool alias is listed with its annotations (a
// client gates its prompts on them), a pointer to the new name and an open input
// schema: about 320 bytes whatever the size of the tool. The arguments are not
// repeated; the strict parse behind the alias still checks them. An argument
// alias is one property without a type, about 40 bytes plus the two names.
//
// Zod is used at runtime here and in `define.ts` only.

import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import type { ToolSpec } from '../core/index.js';

/** Old argument name to the current one. */
export type ArgumentAliases = Readonly<Record<string, string>>;

/**
 * What a listed tool alias accepts. `properties` has to be there, even empty:
 * some clients refuse an object schema without it.
 */
const ALIAS_INPUT_SCHEMA = z.looseObject({});

/**
 * The `tools/list` entry of a deprecated tool name. It is for listing only; a call
 * is resolved to the canonical spec. There is no `outputSchema`, which is allowed
 * beside a result that carries `structuredContent`.
 */
export function aliasListing(spec: ToolSpec, alias: string): ToolSpec {
  return {
    name: alias,
    description: `Deprecated: use ${spec.name}.`,
    ...(spec.package !== undefined ? { package: spec.package } : {}),
    inputSchema: ALIAS_INPUT_SCHEMA,
    annotations: spec.annotations,
    ...(spec.writeTier !== undefined ? { writeTier: spec.writeTier } : {}),
    handler: spec.handler,
  };
}

/** Check a tool's `aliases` on their own; the registry checks them across tools. */
export function assertToolAliases(tool: string, aliases: readonly string[]): void {
  const seen = new Set([tool]);
  for (const alias of aliases) {
    if (alias.trim().length === 0) {
      throw new Error(`defineTool(${tool}): \`aliases\` must not contain a blank name.`);
    }
    if (seen.has(alias)) {
      throw new Error(
        `defineTool(${tool}): alias '${alias}' repeats the tool's name or another alias.`,
      );
    }
    seen.add(alias);
  }
}

/**
 * Check `argumentAliases` against the tool's arguments: an old name must not be a
 * current argument, or a valid call would be rewritten; a new name must be one, or
 * the alias would lead to an "unrecognized key" the caller never sent.
 */
export function assertArgumentAliases(
  tool: string,
  aliases: ArgumentAliases,
  argumentNames: readonly string[],
): void {
  for (const [old, current] of Object.entries(aliases)) {
    if (old.trim().length === 0) {
      throw new Error(
        `defineTool(${tool}): \`argumentAliases\` must not contain a blank name.`,
      );
    }
    if (argumentNames.includes(old)) {
      throw new Error(
        `defineTool(${tool}): argument alias '${old}' is also an argument of the tool.`,
      );
    }
    if (!argumentNames.includes(current)) {
      throw new Error(
        `defineTool(${tool}): argument alias '${old}' points at '${current}', ` +
          'which is not an argument of the tool.',
      );
    }
  }
}

/**
 * The input schema to advertise: the strict one plus the old names, so a client
 * that checks a call against the schema does not refuse an old name as unknown.
 * Never used to parse. The current name stays `required` where it was: the schema
 * leads to the new name, and the server accepts the old one alone.
 */
export function advertiseArgumentAliases(
  schema: z.ZodObject,
  aliases: ArgumentAliases,
): z.ZodObject {
  return schema.safeExtend(
    Object.fromEntries(
      Object.entries(aliases).map(([old, current]) => [
        old,
        z.unknown().optional().describe(`Deprecated: use ${current}.`),
      ]),
    ),
  );
}

/** A call's arguments under their current names, and the aliases that disagreed. */
export interface CanonicalArguments {
  readonly args: Record<string, unknown>;
  /** Old names given with a value that differs from the current name's value. */
  readonly conflicts: readonly string[];
}

/**
 * Rewrite old argument names to the current ones. Every other key is kept, so the
 * strict parse still refuses what it does not know. When both names are given the
 * current one is kept; an equal value is accepted and a different one is reported.
 */
export function canonicalArguments(
  args: Record<string, unknown>,
  aliases: ArgumentAliases | undefined,
): CanonicalArguments {
  if (aliases === undefined) return { args, conflicts: [] };
  const canonical = { ...args };
  const conflicts: string[] = [];
  for (const [old, current] of Object.entries(aliases)) {
    if (!Object.hasOwn(canonical, old)) continue;
    const value = canonical[old];
    delete canonical[old];
    if (!Object.hasOwn(canonical, current)) canonical[current] = value;
    else if (!isDeepStrictEqual(canonical[current], value)) conflicts.push(old);
  }
  return { args: canonical, conflicts };
}

/**
 * The input a tool parses: {@link canonicalArguments}, refusing a conflict with the
 * same error type as the parse itself (reported as `invalid_arguments`). An input
 * that is not an object is left for the parse to refuse.
 */
export function canonicalInput(input: unknown, aliases: ArgumentAliases): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return input;
  const { args, conflicts } = canonicalArguments(
    input as Record<string, unknown>,
    aliases,
  );
  if (conflicts.length === 0) return args;
  throw new z.ZodError(
    conflicts.map((old) => {
      const current = String(aliases[old]);
      return {
        code: 'custom',
        path: [old],
        message:
          `\`${old}\` is the deprecated name of \`${current}\`, and the two were given ` +
          `different values. Send only \`${current}\`.`,
        input: undefined,
      };
    }),
  );
}
