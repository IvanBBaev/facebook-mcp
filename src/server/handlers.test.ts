// The error advice of the real server against the packages it runs (C10, ARC-04):
// an error result never names a `nextTool` that tools/list does not advertise.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import { ambiguousWriteAction, GraphApiError, loadSettings } from '../core/index.js';
import { defineTool } from '../mcp/index.js';
import { shapeFor } from '../tools/index.js';
import {
  ACCESS_TOKEN,
  READ_ONLY_ANNOTATIONS,
  bootstrapPackages,
  connect,
  makeHarness,
  parseResult,
} from '../testing/harness/server.js';

const PROBE = 'facebook_probe_advice';

/**
 * Call a tool that fails with advice to run `verifyTool`, on a server built from
 * the real packages (the probe takes the `ads` slot) and the given settings.
 */
async function failWith(
  verifyTool: string,
  how: 'throws' | 'returns',
  env: Record<string, string>,
): Promise<{ record: Record<string, unknown>; advertised: boolean }> {
  const action = ambiguousWriteAction({ verifyTool });
  const probe = defineTool({
    name: PROBE,
    description: 'Test-only: fail with advice.',
    inputSchema: z.object({}),
    annotations: READ_ONLY_ANNOTATIONS,
    handler: (_input, ctx) => {
      if (how === 'throws') {
        return Promise.reject(
          new GraphApiError('ambiguous write outcome', {
            code: 0,
            httpStatus: 0,
            action,
          }),
        );
      }
      const { nextTool, operatorText } = action;
      const shaped = shapeFor(ctx, { error: 'outcome unknown', nextTool, operatorText });
      return Promise.resolve({ ...shaped, isError: true });
    },
  });
  const { settings } = loadSettings({
    env: { FB_ACCESS_TOKEN: ACCESS_TOKEN, ...env },
    loadEnvFile: false,
  });
  const { deps } = makeHarness({
    settings,
    packages: [
      ...bootstrapPackages().filter((pkg) => pkg.name !== 'ads'),
      {
        name: 'ads',
        title: 'Probe',
        description: 'Test-only package.',
        tools: [probe],
        enabledByDefault: false,
      },
    ],
  });
  const { client, close } = await connect(deps);
  try {
    const listed = await client.listTools();
    const result = (await client.callTool({
      name: PROBE,
      arguments: {},
    })) as CallToolResult;
    assert.equal(result.isError, true);
    return {
      record: parseResult(result),
      advertised: listed.tools.some((tool) => tool.name === verifyTool),
    };
  } finally {
    await close();
  }
}

for (const how of ['throws', 'returns'] as const) {
  test(`a tool that ${how} an error: nextTool is kept only when it is advertised`, async () => {
    const cases: readonly [string, Record<string, string>, boolean][] = [
      ['facebook_list_posts', { FB_TOOL_PACKAGES: 'ads,reader' }, true],
      // Package not loaded.
      ['facebook_list_posts', { FB_TOOL_PACKAGES: 'ads' }, false],
      // Package loaded, its write tools dropped.
      [
        'facebook_reply_to_comment',
        { FB_TOOL_PACKAGES: 'ads,moderation', FB_PACKAGES_READONLY: 'moderation' },
        false,
      ],
    ];
    for (const [tool, env, expected] of cases) {
      const { record, advertised } = await failWith(tool, how, env);
      const label = `${tool} ${JSON.stringify(env)}`;
      assert.equal(advertised, expected, label);
      assert.equal(record['nextTool'], expected ? tool : undefined, label);
      // Either way the model is still told not to repeat the write.
      const advice = String(record[how === 'throws' ? 'action' : 'operatorText']);
      assert.match(advice, /Do NOT retry blindly; verify via/, label);
      assert.equal(
        String(record['action']).includes(`Not available in this deployment: ${tool}.`),
        !expected,
        label,
      );
    }
  });
}
