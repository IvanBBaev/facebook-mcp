// MCP conformance baseline, server/tools (task C30, finding QA-10): tools/list and
// tools/call, on both transports. `lifecycle.test.ts` explains how to read these files.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { loadSettings } from '../core/index.js';
import {
  ERAS,
  expectDeviation,
  openSession,
  openStdio,
  TRANSPORTS,
  WRITE_TOOL,
  type Frame,
} from '../testing/harness/conformance.js';
import { ACCESS_TOKEN, bootstrapPackages } from '../testing/harness/server.js';
import { createPageAdminPackage } from '../tools/index.js';

interface TextBlock {
  readonly type: string;
  readonly text: string;
}

const contentOf = (answer: Frame): readonly TextBlock[] => {
  const content = answer.result?.['content'];
  assert.ok(Array.isArray(content) && content.length > 0, JSON.stringify(answer));
  return content as readonly TextBlock[];
};
const recordOf = (answer: Frame): Record<string, unknown> => {
  const [block] = contentOf(answer);
  assert.equal(block?.type, 'text');
  return JSON.parse(block?.text ?? '') as Record<string, unknown>;
};
const isElicitation = (frame: Frame): boolean => frame.method === 'elicitation/create';

for (const transport of TRANSPORTS) {
  for (const era of ERAS) {
    test(`${transport} ${era} server/tools "Listing Tools" and "Calling Tools": list, read, write preview, refusal`, async () => {
      const session = await openSession(transport);
      try {
        await session.initialize(era);

        const listed = await session.request('tools/list');
        const tools = listed.result?.['tools'] as readonly Record<string, unknown>[];
        assert.ok(tools.some((tool) => tool['name'] === WRITE_TOOL));
        assert.equal(listed.result?.['nextCursor'], undefined, 'one page holds all');

        const read = await session.request('tools/call', {
          name: 'facebook_probe_context',
          arguments: { profile: 'brand-a' },
        });
        assert.notEqual(read.result?.['isError'], true);
        assert.equal(recordOf(read)['profile'], 'brand-a');

        // `arguments` is optional in the CallToolRequest schema.
        const bare = await session.request('tools/call', {
          name: 'facebook_probe_context',
        });
        assert.notEqual(bare.result?.['isError'], true);

        const write = { name: WRITE_TOOL, arguments: { note: 'n' } };
        const preview = recordOf(await session.request('tools/call', write));
        assert.equal(preview['status'], 'preview');

        // "Only use capabilities that were successfully negotiated" (basic/lifecycle,
        // "Operation"): without elicitation the server refuses and asks nothing.
        const refused = await session.request('tools/call', {
          name: WRITE_TOOL,
          arguments: { note: 'n', apply: true, plan_id: preview['planId'] },
        });
        assert.equal(refused.result?.['isError'], true);
        assert.equal(recordOf(refused)['code'], 'confirmation_denied');
        assert.ok(!session.received.some(({ frame }) => isElicitation(frame)));
      } finally {
        await session.close();
      }
    });

    test(`${transport} ${era} server/tools "Error Handling": a failed API call and a rejected input are results with isError`, async () => {
      const session = await openSession(transport);
      try {
        await session.initialize(era);
        const failed = await session.request('tools/call', {
          name: 'facebook_probe_fail',
          arguments: { kind: 'graph' },
        });
        assert.equal(failed.error, undefined);
        assert.equal(failed.result?.['isError'], true);
        assert.match(String(recordOf(failed)['error']), /Permissions error/);

        // 2025-11-25 calls this a tool execution error. The older versions list
        // "Invalid arguments" as a protocol error and "Invalid input data" as a tool
        // error, so an isError result is within their text too.
        const rejected = await session.request('tools/call', {
          name: 'facebook_probe_fail',
          arguments: { kind: 'no such kind' },
        });
        assert.equal(rejected.error, undefined);
        assert.equal(rejected.result?.['isError'], true);
        assert.equal(recordOf(rejected)['code'], 'invalid_arguments');
      } finally {
        await session.close();
      }
    });

    test(`DEVIATION ${transport} ${era} server/tools "Error Handling": an unknown tool is a result with isError, not -32602`, async () => {
      const session = await openSession(transport);
      try {
        await session.initialize(era);
        const answer = await session.request('tools/call', {
          name: 'facebook_no_such_tool',
          arguments: {},
        });
        expectDeviation({
          spec: `${era} server/tools "Error Handling" (unknown tools are protocol errors)`,
          reason:
            'deliberate: a model reads a result, so it can correct the name from didYouMean',
          required: () => assert.equal(answer.error?.code, -32602),
          actual: () => {
            assert.equal(answer.result?.['isError'], true);
            assert.equal(recordOf(answer)['code'], 'unknown_tool');
          },
        });
      } finally {
        await session.close();
      }
    });
  }

  // Elicitation exists since 2025-06-18. Its outcomes are in `index.confirm.test.ts`.
  for (const era of ERAS.filter((version) => version >= '2025-06-18')) {
    test(`${transport} ${era} client/elicitation "Capabilities": a client that declares it is asked, and its answer authorizes the write`, async () => {
      const session = await openSession(transport);
      try {
        // The bare object means form mode (2025-11-25), and is all that 2025-06-18 has.
        await session.initialize(era, { elicitation: {} });
        const args = { note: 'n' };
        const preview = recordOf(
          await session.request('tools/call', { name: WRITE_TOOL, arguments: args }),
        );
        const applied = session.request('tools/call', {
          name: WRITE_TOOL,
          arguments: { ...args, apply: true, plan_id: preview['planId'] },
        });
        const { frame: prompt, via } = await session.waitFor(({ frame }) =>
          isElicitation(frame),
        );
        assert.ok(typeof prompt.id === 'string' || typeof prompt.id === 'number');
        assert.equal(typeof prompt.params?.['message'], 'string');
        assert.ok([undefined, 'form'].includes(prompt.params?.['mode'] as undefined));
        const schema = prompt.params?.['requestedSchema'] as Record<string, unknown>;
        assert.equal(schema['type'], 'object');

        await session.send({
          jsonrpc: '2.0',
          id: prompt.id,
          result: { action: 'accept', content: { confirm: true } },
        });
        assert.equal(recordOf(await applied)['status'], 'applied');

        // basic/transports: the prompt belongs to the running call, so it comes on that
        // call's stream. No GET stream is open here: a client need not have one.
        assert.equal(via, transport === 'http' ? 'POST' : 'stdout');
      } finally {
        await session.close();
      }
    });
  }

  test(`${transport} 2025-11-25 basic/utilities/cancellation "Behavior Requirements": cancelling a call withdraws its prompt, and nothing is written`, async () => {
    const session = await openSession(transport);
    try {
      await session.initialize(ERAS[0], { elicitation: {} });
      const args = { note: 'n' };
      const preview = recordOf(
        await session.request('tools/call', { name: WRITE_TOOL, arguments: args }),
      );
      await session.send({
        jsonrpc: '2.0',
        id: 'apply',
        method: 'tools/call',
        params: {
          name: WRITE_TOOL,
          arguments: { ...args, apply: true, plan_id: preview['planId'] },
        },
      });
      const { frame: prompt } = await session.waitFor(({ frame }) =>
        isElicitation(frame),
      );
      await session.send({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 'apply' },
      });
      await session.waitFor(
        ({ frame }) =>
          frame.method === 'notifications/cancelled' &&
          frame.params?.['requestId'] === prompt.id,
      );
      // An answer that comes too late authorizes nothing.
      await session.send({
        jsonrpc: '2.0',
        id: prompt.id,
        result: { action: 'accept', content: { confirm: true } },
      });
      assert.deepEqual((await session.request('ping')).result, {});
      assert.deepEqual(session.responsesTo('apply'), []);
      assert.ok(
        session.harness.journal.entries.every((entry) => entry.outcome !== 'applied'),
      );
    } finally {
      await session.close();
    }
  });

  test(`DEVIATION ${transport} 2025-11-25 server/tools "Error Handling": arguments that are not an object are a result with isError, not -32602`, async () => {
    const session = await openSession(transport);
    try {
      await session.initialize(ERAS[0]);
      const answer = await session.request('tools/call', {
        name: 'facebook_probe_context',
        arguments: null,
      });
      expectDeviation({
        spec: '2025-11-25 server/tools "Error Handling" (a request that fails the CallToolRequest schema is a protocol error)',
        reason: 'deliberate: see TolerantCallToolRequestSchema in src/server/schema.ts',
        required: () => assert.equal(answer.error?.code, -32602),
        actual: () => {
          assert.equal(answer.result?.['isError'], true);
          assert.equal(recordOf(answer)['code'], 'invalid_arguments');
        },
      });
    } finally {
      await session.close();
    }
  });

  test(`DEVIATION ${transport} 2025-11-25 server/tools "Error Handling": tools/call without a name is -32603, not -32602`, async () => {
    const session = await openSession(transport);
    try {
      await session.initialize(ERAS[0]);
      const answer = await session.request('tools/call', { arguments: {} });
      expectDeviation({
        spec: '2025-11-25 server/tools "Error Handling" and JSON-RPC 2.0 §5.1 (invalid parameters are -32602)',
        reason: 'SDK 1.x reports a failed request schema as an internal error',
        required: () => assert.equal(answer.error?.code, -32602),
        actual: () => assert.equal(answer.error?.code, -32603),
      });
    } finally {
      await session.close();
    }
  });

  test(`DEVIATION ${transport} 2025-11-25 server/utilities/pagination "Error Handling": an invalid cursor is ignored, not -32602`, async () => {
    const session = await openSession(transport);
    try {
      await session.initialize(ERAS[0]);
      const answer = await session.request('tools/list', { cursor: 'not-a-cursor' });
      expectDeviation({
        spec: '2025-11-25 server/utilities/pagination "Error Handling" (SHOULD be -32602)',
        reason: 'the list is one page and never issues a cursor, so none is checked',
        required: () => assert.equal(answer.error?.code, -32602),
        actual: () => assert.ok(Array.isArray(answer.result?.['tools'])),
      });
    } finally {
      await session.close();
    }
  });
}

test('stdio 2025-11-25 server/tools "Tool" and "Tool Names": every shipped tool is well-formed', async () => {
  const { settings } = loadSettings({
    env: { FB_ACCESS_TOKEN: ACCESS_TOKEN, FB_TOOL_PACKAGES: 'all' },
    loadEnvFile: false,
  });
  const session = await openStdio({
    settings,
    packages: [...bootstrapPackages(), createPageAdminPackage()],
  });
  try {
    await session.initialize(ERAS[0]);
    const listed = await session.request('tools/list');
    const tools = listed.result?.['tools'] as readonly {
      name: string;
      description?: unknown;
      inputSchema: { type?: unknown };
      outputSchema?: { type?: unknown };
    }[];
    assert.ok(tools.length > 0);
    for (const tool of tools) {
      assert.match(tool.name, /^[A-Za-z0-9_.-]{1,128}$/);
      assert.equal(typeof tool.description, 'string', tool.name);
      assert.equal(tool.inputSchema.type, 'object', tool.name);
      if (tool.outputSchema) assert.equal(tool.outputSchema.type, 'object', tool.name);
    }
    assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length);
  } finally {
    await session.close();
  }
});
