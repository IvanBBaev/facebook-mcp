// MCP conformance baseline, base protocol (task C30, finding QA-10): cancellation,
// progress, malformed messages, batches. `lifecycle.test.ts` explains how to read it.
//
// "No answer" is checked with a barrier: a ping sent afterwards is answered, and by
// then nothing else has arrived.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  conformanceProbe,
  ERAS,
  expectDeviation,
  openHttp,
  openSession,
  openStdio,
  TRANSPORTS,
  WAIT_TOOL,
  type Frame,
} from '../testing/harness/conformance.js';

const cancel = (requestId: unknown): Frame => ({
  jsonrpc: '2.0',
  method: 'notifications/cancelled',
  params: { requestId, reason: 'conformance test' },
});

for (const transport of TRANSPORTS) {
  for (const era of ERAS) {
    test(`${transport} ${era} basic/utilities/cancellation "Behavior Requirements": a cancelled call stops and is not answered`, async () => {
      const probe = conformanceProbe();
      const session = await openSession(transport, { packages: probe.packages });
      try {
        await session.initialize(era);
        await session.send({
          jsonrpc: '2.0',
          id: 'slow',
          method: 'tools/call',
          params: { name: WAIT_TOOL, arguments: {} },
        });
        await probe.started;
        await session.send(cancel('slow'));
        assert.equal(await probe.outcome, 'cancelled');
        assert.deepEqual((await session.request('ping')).result, {});
        assert.deepEqual(session.responsesTo('slow'), []);
      } finally {
        await session.close();
      }
    });

    test(`${transport} ${era} basic/utilities/progress "Progress Flow": updates carry the token, increase, and stop before the response`, async () => {
      // Both token types are legal; 0 is the one a truthiness check would lose.
      for (const progressToken of ['token-a', 0]) {
        const probe = conformanceProbe();
        const session = await openSession(transport, { packages: probe.packages });
        try {
          await session.initialize(era);
          const before = session.received.length;
          probe.release();
          const answer = await session.request('tools/call', {
            name: WAIT_TOOL,
            arguments: {},
            _meta: { progressToken },
          });
          assert.notEqual(answer.result?.['isError'], true);
          await session.request('ping');
          const frames = session.received.slice(before).map(({ frame }) => frame);
          assert.deepEqual(frames.slice(0, 2), [
            {
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progressToken, progress: 1, total: 2 },
            },
            {
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progressToken, progress: 2, total: 2, message: 'waiting' },
            },
          ]);
          assert.equal(frames[2], answer);
          assert.equal(frames.length, 4, 'nothing but the ping answer follows');
        } finally {
          await session.close();
        }
      }
    });
  }

  test(`${transport} 2025-11-25 basic/utilities/cancellation "Error Handling": unknown, completed and malformed cancellations are ignored`, async () => {
    const session = await openSession(transport);
    try {
      await session.initialize(ERAS[0]);
      await session.request('ping', undefined, 'done');
      const before = session.received.length;
      await session.send(cancel('never-sent'));
      await session.send(cancel('done'));
      await session.send({ jsonrpc: '2.0', method: 'notifications/cancelled' });
      // basic "Notifications": the receiver must not answer, known method or not.
      await session.send({ jsonrpc: '2.0', method: 'notifications/unheard_of' });
      assert.deepEqual((await session.request('ping')).result, {});
      assert.equal(session.received.length, before + 1);
    } finally {
      await session.close();
    }
  });

  test(`DEVIATION ${transport} 2025-11-25 basic/utilities/cancellation "Behavior Requirements": the request with id 0 cannot be cancelled`, async () => {
    const probe = conformanceProbe();
    const session = await openSession(transport, { packages: probe.packages });
    try {
      await session.initialize(ERAS[0]);
      const answer = session.request('tools/call', { name: WAIT_TOOL, arguments: {} }, 0);
      await probe.started;
      await session.send(cancel(0));
      await session.request('ping');
      // Decides the outcome only if the cancellation did not.
      probe.release();
      const outcome = await probe.outcome;
      expectDeviation({
        spec: '2025-11-25 basic/utilities/cancellation "Behavior Requirements" (SHOULD stop processing; 0 is a legal id)',
        reason: 'SDK 1.x drops a cancellation whose requestId is falsy',
        required: () => assert.equal(outcome, 'cancelled'),
        actual: () => assert.equal(outcome, 'released'),
      });
      assert.equal((await answer).id, 0);
    } finally {
      await session.close();
    }
  });
}

/** Messages a server cannot act on, with the code JSON-RPC 2.0 §5.1 gives them. */
const MALFORMED = [
  { what: 'text that is not JSON', text: '{"jsonrpc":"2.0","id":', code: -32700 },
  { what: 'a wrong jsonrpc version', text: '{"jsonrpc":"1.0","id":9,"method":"ping"}' },
  { what: 'a request without a method', text: '{"jsonrpc":"2.0","id":9}' },
  { what: 'a null id', text: '{"jsonrpc":"2.0","id":null,"method":"ping"}' },
  { what: 'a fractional id', text: '{"jsonrpc":"2.0","id":1.5,"method":"ping"}' },
].map((row) => ({ code: -32600, ...row }));

const errorCode = (frames: readonly Frame[]): number | undefined =>
  frames.find((frame) => frame.error !== undefined)?.error?.code;

for (const { what, text, code } of MALFORMED) {
  test(`DEVIATION stdio 2025-11-25 basic "Messages", JSON-RPC 2.0 §5: ${what} is dropped, not answered with ${String(code)}`, async () => {
    const session = await openStdio();
    try {
      await session.initialize(ERAS[0]);
      const before = session.received.length;
      await session.sendRaw(text);
      assert.deepEqual((await session.request('ping')).result, {}, 'the session lives');
      const frames = session.received.slice(before).map(({ frame }) => frame);
      expectDeviation({
        spec: `JSON-RPC 2.0 §5 and §5.1 (an error with a null id and code ${String(code)})`,
        reason:
          'SDK 1.x only reports it on transport.onerror, which the server logs to stderr',
        required: () => assert.equal(errorCode(frames), code),
        actual: () => assert.equal(frames.length, 1, 'only the ping is answered'),
      });
    } finally {
      await session.close();
    }
  });

  test(`${code === -32700 ? '' : 'DEVIATION '}http 2025-11-25 basic/transports "Sending Messages to the Server": ${what} is refused with 400 and -32700`, async () => {
    const session = await openHttp();
    try {
      await session.initialize(ERAS[0]);
      const answer = await session.exchange({ body: text });
      assert.equal(answer.status, 400);
      const body = JSON.parse(await answer.body) as Frame;
      assert.equal(body.jsonrpc, '2.0');
      assert.equal(body.id, null, 'JSON-RPC 2.0 §5: the id could not be read');
      if (code === -32700) {
        assert.equal(body.error?.code, -32700);
      } else {
        expectDeviation({
          spec: 'JSON-RPC 2.0 §5.1 (valid JSON that is not a request is -32600)',
          reason: 'SDK 1.x uses the parse-error code for both',
          required: () => assert.equal(body.error?.code, -32600),
          actual: () => assert.equal(body.error?.code, -32700),
        });
      }
    } finally {
      await session.close();
    }
  });
}

const BATCH = JSON.stringify(
  ['b1', 'b2'].map((id) => ({ jsonrpc: '2.0', id, method: 'ping' })),
);

test('http 2025-03-26 basic "Batching": every request of a batch is answered', async () => {
  const session = await openHttp();
  try {
    await session.initialize('2025-03-26');
    const answer = await session.exchange({ body: BATCH });
    assert.equal(answer.status, 200);
    await answer.body;
    for (const id of ['b1', 'b2']) {
      assert.deepEqual(session.responsesTo(id), [{ jsonrpc: '2.0', id, result: {} }]);
    }
  } finally {
    await session.close();
  }
});

test('DEVIATION stdio 2025-03-26 basic "Batching": a batch is dropped', async () => {
  const session = await openStdio();
  try {
    await session.initialize('2025-03-26');
    await session.sendRaw(BATCH);
    await session.request('ping');
    const answered = ['b1', 'b2'].flatMap((id) => session.responsesTo(id)).length;
    expectDeviation({
      spec: '2025-03-26 basic "Batching" (MUST support receiving batches)',
      reason:
        'SDK 1.x parses one message per line; only this version has batches (2025-06-18 removed them)',
      required: () => assert.equal(answered, 2),
      actual: () => assert.equal(answered, 0),
    });
  } finally {
    await session.close();
  }
});

for (const era of ERAS.filter((version) => version >= '2025-06-18')) {
  test(`DEVIATION http ${era} basic/transports "Sending Messages to the Server": a batch is still accepted`, async () => {
    const session = await openHttp();
    try {
      await session.initialize(era);
      const answer = await session.exchange({ body: BATCH });
      await answer.body;
      expectDeviation({
        spec: `${era} basic/transports "Sending Messages to the Server" (the body MUST be a single message)`,
        reason:
          'the rule binds the client; SDK 1.x tolerates a batch whatever was negotiated',
        required: () => assert.equal(answer.status, 400),
        actual: () => assert.equal(answer.status, 200),
      });
    } finally {
      await session.close();
    }
  });
}
