// Tool and argument aliases at definition and registration time (C06, AUX-07), and
// the registry's answer for a name the configuration leaves out (ARC-13). The
// behaviour over a real session is in `src/server/aliases.test.ts`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';

import {
  loadSettings,
  type PackageName,
  type PackageSpec,
  type Settings,
  type ToolContext,
  type ToolSpec,
  type WriteMode,
} from '../core/index.js';
import { canonicalArguments, canonicalInput } from './aliases.js';
import { defineTool, type ToolDefinition } from './define.js';
import { createRegistry, RegistryError } from './registry.js';

const ctx = {} as ToolContext;

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;
const WRITE = { ...READ_ONLY, readOnlyHint: false, destructiveHint: true } as const;

const INPUT = z.object({
  post_id: z.string().describe('The post.'),
  limit: z.number().optional().describe('Rows.'),
});

/** A tool that answers with the arguments its handler received. */
function tool(name: string, extra: Partial<ToolDefinition<typeof INPUT>> = {}): ToolSpec {
  return defineTool({
    name,
    title: 'A tool',
    description: 'A description that a listing must not repeat for the old name.',
    inputSchema: INPUT,
    outputSchema: z.looseObject({}),
    annotations: READ_ONLY,
    handler: (input) =>
      Promise.resolve({ content: [{ type: 'text', text: JSON.stringify(input) }] }),
    ...extra,
  });
}

function pkg(
  name: PackageName,
  tools: readonly ToolSpec[],
  writeModeDefault?: WriteMode,
): PackageSpec {
  return {
    name,
    tools,
    enabledByDefault: false,
    ...(writeModeDefault !== undefined ? { writeModeDefault } : {}),
  };
}

function settings(env: Record<string, string>): Settings {
  return loadSettings({
    env: { FB_ACCESS_TOKEN: 'placeholder', ...env },
    loadEnvFile: false,
  }).settings;
}

const CORE = pkg('core', [tool('facebook_core')]);

// ---------------------------------------------------------------------------
// defineTool: what a definition may declare
// ---------------------------------------------------------------------------

test('a tool without aliases carries no alias field and the plain strict schema', () => {
  const spec = tool('facebook_x', { aliases: [], argumentAliases: {} });
  assert.equal('aliases' in spec, false);
  assert.equal('argumentAliases' in spec, false);
  assert.deepEqual(Object.keys((spec.inputSchema as typeof INPUT).shape), [
    'post_id',
    'limit',
  ]);
});

test('a malformed alias declaration fails at definition time', () => {
  const cases: readonly [Partial<ToolDefinition<typeof INPUT>>, RegExp][] = [
    [{ aliases: [' '] }, /blank name/],
    [{ aliases: ['facebook_x'] }, /alias 'facebook_x' repeats/],
    [{ aliases: ['facebook_a', 'facebook_a'] }, /alias 'facebook_a' repeats/],
    [{ argumentAliases: { '': 'post_id' } }, /blank name/],
    [{ argumentAliases: { limit: 'post_id' } }, /'limit' is also an argument/],
    // The type already refuses these two; a cast stands in for a hand-built map.
    [{ argumentAliases: { a: 'nope' as 'limit' } }, /points at 'nope'/],
    [
      { argumentAliases: { a: 'post_id', b: 'a' as 'limit' } },
      /'b' points at 'a', which is not an argument/,
    ],
  ];
  for (const [extra, message] of cases) {
    assert.throws(() => tool('facebook_x', extra), message);
  }
});

test('ARC-10: logFields must name current arguments, not unknown or deprecated ones', () => {
  assert.deepEqual(tool('facebook_x', { logFields: ['post_id'] }).logFields, ['post_id']);
  assert.throws(
    () => tool('facebook_x', { logFields: ['limit', 'gone'] }),
    /`logFields` names gone, which is not an argument of the tool \(post_id, limit\)/,
  );
  assert.throws(
    () =>
      tool('facebook_x', {
        logFields: ['object_id'],
        argumentAliases: { object_id: 'post_id' },
      }),
    /`logFields` names object_id/,
  );
});

// ---------------------------------------------------------------------------
// Argument aliases
// ---------------------------------------------------------------------------

test('an old argument name reaches the handler under the current one', async () => {
  const spec = tool('facebook_x', {
    argumentAliases: { object_id: 'post_id', count: 'limit' },
  });
  const seen = async (input: unknown): Promise<unknown> =>
    JSON.parse((await spec.handler(input, ctx)).content[0]?.text ?? '');
  const canonical = { post_id: '1', limit: 2 };
  assert.deepEqual(await seen({ object_id: '1', count: 2 }), canonical);
  assert.deepEqual(await seen({ post_id: '1', count: 2 }), canonical);
  assert.deepEqual(await seen(canonical), canonical);
  // Both names, one value: not ambiguous.
  assert.deepEqual(await seen({ object_id: '1', post_id: '1', limit: 2 }), canonical);
});

test('an alias weakens nothing in the strict parse', async () => {
  const spec = tool('facebook_x', { argumentAliases: { object_id: 'post_id' } });
  const refused = async (input: unknown): Promise<z.core.$ZodIssue[]> => {
    try {
      await spec.handler(input, ctx);
    } catch (err) {
      assert.ok(err instanceof z.ZodError, String(err));
      return err.issues;
    }
    return assert.fail(`accepted ${JSON.stringify(input)}`);
  };

  const [unknown] = await refused({ object_id: '1', objectid: '2' });
  assert.equal(unknown?.code, 'unrecognized_keys');
  // The value is checked by the current argument's schema and named after it.
  assert.deepEqual((await refused({ object_id: 7 }))[0]?.path, ['post_id']);
  assert.deepEqual((await refused({}))[0]?.path, ['post_id']);
  // An own `__proto__` key survives the rewrite, so it is still refused.
  const polluted: unknown = JSON.parse('{"object_id":"1","__proto__":{"limit":1}}');
  assert.equal((await refused(polluted))[0]?.code, 'unrecognized_keys');
  for (const input of [null, [], 'text']) {
    assert.equal((await refused(input))[0]?.code, 'invalid_type');
  }
});

test('an old and a new name with different values are refused, by name only', () => {
  const aliases = { object_id: 'post_id', count: 'limit' };
  assert.throws(
    () => canonicalInput({ object_id: 'secret-a', post_id: 'secret-b' }, aliases),
    (err: unknown) => {
      assert.ok(err instanceof z.ZodError);
      assert.deepEqual(err.issues[0]?.path, ['object_id']);
      assert.match(err.issues[0]?.message ?? '', /Send only `post_id`/);
      assert.doesNotMatch(err.message, /secret/);
      return true;
    },
  );
  // Two old names of one argument disagree in the same way.
  const { args, conflicts } = canonicalArguments(
    { a: [1], b: [2] },
    { a: 'ids', b: 'ids' },
  );
  assert.deepEqual([args, conflicts], [{ ids: [1] }, ['b']]);
  assert.deepEqual(canonicalArguments({ a: [1], ids: [1] }, { a: 'ids' }).conflicts, []);
});

test('canonicalArguments leaves the arguments of the caller alone', () => {
  const sent = { object_id: '1' };
  assert.deepEqual(canonicalArguments(sent, { object_id: 'post_id' }).args, {
    post_id: '1',
  });
  assert.deepEqual(sent, { object_id: '1' });
  assert.equal(canonicalArguments(sent, undefined).args, sent);
});

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

test('the registry resolves an alias to the canonical spec and lists it once', () => {
  const registry = createRegistry(
    [
      CORE,
      pkg('ads', [
        tool('facebook_new', {
          aliases: ['facebook_old', 'facebook_older'],
          annotations: WRITE,
          writeTier: 'irreversible',
        }),
        tool('facebook_plain'),
      ]),
    ],
    settings({ FB_TOOL_PACKAGES: 'ads' }),
  );
  const canonical = registry.get('facebook_new');
  assert.equal(registry.get('facebook_old'), canonical);
  assert.equal(registry.has('facebook_older'), true);
  assert.equal(canonical?.name, 'facebook_new');
  assert.deepEqual(
    registry.tools.map((t) => t.name),
    ['facebook_core', 'facebook_new', 'facebook_plain'],
    'an alias is not a tool',
  );
  assert.deepEqual(
    registry.listing.map((t) => t.name),
    [...registry.tools.map((t) => t.name), 'facebook_old', 'facebook_older'],
  );
  assert.deepEqual(
    [...registry.aliases],
    [
      ['facebook_old', 'facebook_new'],
      ['facebook_older', 'facebook_new'],
    ],
  );

  const listed = registry.listing.find((t) => t.name === 'facebook_old');
  assert.equal(listed?.description, 'Deprecated: use facebook_new.');
  assert.equal(listed.annotations, canonical?.annotations);
  assert.equal(listed.writeTier, 'irreversible');
  assert.equal(listed.package, 'ads');
  assert.equal(listed.title, undefined);
  assert.equal(listed.outputSchema, undefined);
});

test('an alias gets the write mode of its tool', () => {
  const registry = createRegistry(
    [
      CORE,
      pkg('moderation', [tool('facebook_new', { aliases: ['facebook_old'] })], 'apply'),
    ],
    settings({ FB_TOOL_PACKAGES: 'moderation' }),
  );
  assert.equal(registry.writeModeFor('facebook_core'), 'plan');
  assert.equal(registry.writeModeFor('facebook_new'), 'apply');
  assert.equal(registry.writeModeFor('facebook_old'), 'apply');
});

test('deny, read-only and selection remove a tool and its aliases together', () => {
  const packages = [
    CORE,
    pkg('posts', [
      tool('facebook_read', { aliases: ['facebook_read_old'] }),
      tool('facebook_write', {
        aliases: ['facebook_write_old'],
        annotations: WRITE,
        writeTier: 'reversible',
      }),
    ]),
  ];
  const READ = ['facebook_read', 'facebook_read_old'];
  const WRITES = ['facebook_write', 'facebook_write_old'];
  const cases: readonly [Record<string, string>, string[], RegExp][] = [
    [{ FB_TOOL_PACKAGES: 'posts' }, [], /^$/],
    [
      { FB_TOOL_PACKAGES: 'posts', FB_TOOL_PACKAGES_READONLY: 'posts' },
      WRITES,
      /^FB_TOOL_PACKAGES_READONLY .*drops the write tools of package 'posts'$/,
    ],
    [
      { FB_TOOL_PACKAGES: 'posts', FB_TOOL_PACKAGES_DENY: 'posts' },
      [...READ, ...WRITES],
      /^package 'posts' is not loaded/,
    ],
    [
      { FB_TOOL_PACKAGES: 'reader' },
      [...READ, ...WRITES],
      /^package 'posts' is not loaded/,
    ],
  ];
  for (const [env, off, reason] of cases) {
    const label = JSON.stringify(env);
    const registry = createRegistry([...packages, pkg('reader', [])], settings(env));
    assert.deepEqual([...registry.disabled.keys()], off, label);
    const listed = registry.listing.map((t) => t.name);
    for (const name of [...READ, ...WRITES]) {
      const on = !off.includes(name);
      assert.equal(registry.has(name), on, `${label} ${name}`);
      assert.equal(registry.get(name) !== undefined, on, `${label} ${name}`);
      assert.equal(listed.includes(name), on, `${label} ${name}`);
      if (!on) assert.match(registry.disabled.get(name) ?? '', reason, label);
    }
  }
});

test('an alias that collides with a tool or another alias fails in every configuration', () => {
  const collisions: readonly PackageSpec[][] = [
    // An alias against a tool, in either order, and inside one package.
    [
      pkg('posts', [tool('facebook_a', { aliases: ['facebook_b'] })]),
      pkg('ads', [tool('facebook_b')]),
    ],
    [
      pkg('ads', [tool('facebook_b')]),
      pkg('posts', [tool('facebook_a', { aliases: ['facebook_b'] })]),
    ],
    [pkg('posts', [tool('facebook_a', { aliases: ['facebook_b'] }), tool('facebook_b')])],
    // An alias against an alias.
    [
      pkg('posts', [tool('facebook_a', { aliases: ['facebook_b'] })]),
      pkg('ads', [tool('facebook_c', { aliases: ['facebook_b'] })]),
    ],
  ];
  for (const packages of collisions) {
    const configurations: readonly Record<string, string>[] = [
      { FB_TOOL_PACKAGES: 'posts' },
      { FB_TOOL_PACKAGES: 'posts', FB_TOOL_PACKAGES_READONLY: 'posts' },
    ];
    for (const env of configurations) {
      assert.throws(
        () => createRegistry([CORE, ...packages], settings(env)),
        (err: unknown) =>
          err instanceof RegistryError &&
          /duplicate tool name 'facebook_b'/.test(err.message),
      );
    }
  }
});
