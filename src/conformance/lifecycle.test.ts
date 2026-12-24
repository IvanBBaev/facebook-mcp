// MCP conformance baseline, lifecycle (task C30, finding QA-10): initialize, version
// negotiation, capabilities, ping. Runs on both transports for every version the
// server negotiates.
//
// How to read this directory:
//   - each test names the specification version, page and section it checks. The
//     pages are https://modelcontextprotocol.io/specification/<version>/<page>;
//     where a rule is the same in several versions, the newest is named;
//   - `expectDeviation` pins behaviour that differs from the specification, with the
//     reason. It fails when the behaviour changes, also when it becomes conforming;
//   - MCP 2026-07-28 removes initialize, ping and HTTP sessions. SDK 1.x does not
//     speak it. The move to SDK v2 (wave 4) extends `ERAS`; it must leave the rows of
//     the four older versions as they are.
//
// Covered elsewhere, not repeated here: the bytes of tools/list and sample results
// (`src/contract/`), output schemas (`src/output-schema.test.ts`), stdout purity,
// framing and shutdown (`src/mcp/transport.test.ts`), the packed server's handshake
// (`src/cold-start.test.ts`), and confirmation outcomes (`src/index.confirm.test.ts`).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '@modelcontextprotocol/sdk/types.js';

import {
  ERAS,
  expectDeviation,
  initializeParams,
  openSession,
  openStdio,
  TRANSPORTS,
} from '../testing/harness/conformance.js';

test('the era matrix covers every version the SDK accepts', () => {
  // 2024-10-07 predates the first published specification: negotiated, not tested.
  assert.deepEqual(SUPPORTED_PROTOCOL_VERSIONS, [...ERAS, '2024-10-07']);
  assert.equal(LATEST_PROTOCOL_VERSION, ERAS[0]);
});

test('expectDeviation fails when the server conforms or deviates differently', () => {
  const holds = (): void => undefined;
  const fails = (): void => assert.fail('differs');
  const row = { spec: 'the rule', reason: 'none' };
  expectDeviation({ ...row, required: fails, actual: holds });
  assert.throws(
    () => expectDeviation({ ...row, required: holds, actual: holds }),
    /now conforms to the rule/,
  );
  assert.throws(
    () => expectDeviation({ ...row, required: fails, actual: fails }),
    /differs/,
  );
});

for (const transport of TRANSPORTS) {
  for (const era of ERAS) {
    test(`${transport} ${era} basic/lifecycle "Version Negotiation" and "Initialization": a supported version is echoed with capabilities and serverInfo`, async () => {
      const session = await openSession(transport);
      try {
        const answer = await session.initialize(era);
        assert.equal(answer.jsonrpc, '2.0');
        assert.equal(answer.error, undefined);
        const { instructions, ...rest } = answer.result ?? {};
        assert.deepEqual(rest, {
          protocolVersion: era,
          // "Capability Negotiation": only what the server offers. No listChanged,
          // since the tool set never changes while the server runs.
          capabilities: { tools: {} },
          serverInfo: { name: 'facebook-mcp', version: '1.2.3-test' },
        });
        assert.equal(typeof instructions, 'string');
      } finally {
        await session.close();
      }
    });

    test(`${transport} ${era} basic/utilities/ping "Behavior Requirements": ping gets an empty result`, async () => {
      const session = await openSession(transport);
      try {
        await session.initialize(era);
        // String and integer ids are both legal, and are echoed with their type
        // (basic, "Requests" and "Responses").
        for (const id of ['ping-1', 41, 0]) {
          assert.deepEqual(await session.request('ping', undefined, id), {
            jsonrpc: '2.0',
            id,
            result: {},
          });
        }
      } finally {
        await session.close();
      }
    });
  }

  test(`${transport} 2025-11-25 basic/lifecycle "Version Negotiation": an unsupported version is answered with the latest supported one`, async () => {
    // 2026-07-28 is published but unknown to SDK 1.x: wave 4 changes this row.
    for (const requested of ['2026-07-28', '1999-01-01']) {
      const session = await openSession(transport);
      try {
        const answer = await session.initialize(requested);
        assert.equal(answer.result?.['protocolVersion'], ERAS[0]);
      } finally {
        await session.close();
      }
    }
  });

  test(`${transport} 2025-11-25 basic/lifecycle "Capability Negotiation": methods of undeclared capabilities are -32601`, async () => {
    const session = await openSession(transport);
    try {
      await session.initialize(ERAS[0]);
      for (const method of [
        'resources/list',
        'prompts/list',
        'logging/setLevel',
        'completion/complete',
        'tasks/list',
        // 2026-07-28 server/discover: clients of that version use it as a probe.
        'server/discover',
      ]) {
        const answer = await session.request(method, {});
        assert.equal(answer.error?.code, -32601, method);
        assert.equal(answer.result, undefined, method);
      }
    } finally {
      await session.close();
    }
  });
}

test('stdio 2025-11-25 basic/lifecycle "Initialization": ping is answered before initialize', async () => {
  const session = await openStdio();
  try {
    assert.deepEqual((await session.request('ping')).result, {});
  } finally {
    await session.close();
  }
});

test('DEVIATION stdio 2025-11-25 basic/lifecycle "Initialization": requests are served before initialize', async () => {
  const session = await openStdio();
  try {
    const answer = await session.request('tools/list');
    expectDeviation({
      spec: '2025-11-25 basic/lifecycle "Initialization" (MUST be the first interaction)',
      reason:
        'SDK 1.x does not track the phase on stdio; HTTP refuses, for want of a session',
      required: () => assert.ok(answer.error),
      actual: () => assert.ok(Array.isArray(answer.result?.['tools'])),
    });
  } finally {
    await session.close();
  }
});

test('DEVIATION stdio 2025-11-25 basic "Error Responses", JSON-RPC 2.0 §5.1: initialize without a protocolVersion is -32603, not -32602', async () => {
  const session = await openStdio();
  try {
    const params = initializeParams(ERAS[0]);
    delete params['protocolVersion'];
    const answer = await session.request('initialize', params);
    expectDeviation({
      spec: 'JSON-RPC 2.0 §5.1 (invalid method parameters are -32602)',
      reason: 'SDK 1.x reports a failed request schema as an internal error',
      required: () => assert.equal(answer.error?.code, -32602),
      actual: () => assert.equal(answer.error?.code, -32603),
    });
  } finally {
    await session.close();
  }
});
