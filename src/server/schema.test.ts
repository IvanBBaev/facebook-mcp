// Tests for the `tools/list` projection in `server/schema.ts`: the schemas carry
// no `$schema` (AUX-11), and they mean the same without it.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';

import { loadSettings } from '../core/index.js';
import type { PackageSpec, ToolSpec } from '../core/index.js';
import { createRegistry } from '../mcp/index.js';
import * as packages from '../tools/index.js';

import { toMcpTool } from './schema.js';

type Factory = (deps: { serverVersion: string; sdkVersion: string }) => PackageSpec;

/** Every tool the server can advertise. */
function allTools(): readonly ToolSpec[] {
  const specs = Object.entries(packages)
    .filter(([name]) => /^create[A-Za-z0-9]*Package$/.test(name))
    .map(([, factory]) =>
      (factory as Factory)({ serverVersion: '0.0.0', sdkVersion: '0.0.0' }),
    );
  const { settings } = loadSettings({
    env: { FB_ACCESS_TOKEN: 'placeholder-token', FB_TOOL_PACKAGES: 'all' },
    loadEnvFile: false,
  });
  return createRegistry(specs, settings).tools;
}

test('no advertised schema carries $schema, and each reads the same in both dialects', () => {
  const tools = allTools();
  assert.ok(tools.length > 0);
  for (const spec of tools) {
    const wire = toMcpTool(spec);
    for (const [zod, emitted, pipeStrategy] of [
      [spec.inputSchema, wire.inputSchema, 'input'],
      [spec.outputSchema, wire.outputSchema, 'output'],
    ] as const) {
      if (zod === undefined) {
        assert.equal(emitted, undefined, spec.name);
        continue;
      }
      assert.equal('$schema' in (emitted ?? {}), false, spec.name);
      // MCP reads the emitted schema as 2020-12; the SDK client's Ajv compiles it as
      // draft-07. They agree only while no tool uses a construct the dialects spell
      // differently (a tuple, a shared definition), so such a tool fails here.
      for (const target of ['draft-2020-12', 'draft-7'] as const) {
        const { $schema, ...rest } = toJsonSchemaCompat(zod, { target, pipeStrategy });
        assert.equal(typeof $schema, 'string');
        assert.deepEqual(emitted, rest, `${spec.name} ${pipeStrategy} as ${target}`);
      }
    }
  }
});
