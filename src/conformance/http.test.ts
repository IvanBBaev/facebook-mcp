// MCP conformance baseline, Streamable HTTP (task C30, finding QA-10): responses,
// sessions, the protocol-version header, Origin and Host. `lifecycle.test.ts` explains
// how to read it. The transport exists since 2025-03-26; its page is basic/transports.
//
// The variants of a bad Origin, Host or bearer, the body limit and the bind address
// are in `src/mcp/transport.test.ts`; here is one row per rule, on the real server.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ERAS,
  expectDeviation,
  initializeParams,
  openHttp,
  type Frame,
  type HttpWireSession,
} from '../testing/harness/conformance.js';

const PING = JSON.stringify({ jsonrpc: '2.0', id: 'p', method: 'ping' });
const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 'init',
  method: 'initialize',
  params: initializeParams(ERAS[0]),
});

/** Run `body` on a fresh server, initialized with the latest version by default. */
async function withHttp(
  body: (session: HttpWireSession) => Promise<void>,
  era: string | null = ERAS[0],
): Promise<void> {
  const session = await openHttp();
  try {
    if (era !== null) await session.initialize(era);
    await body(session);
  } finally {
    await session.close();
  }
}

test('http 2025-11-25 "Sending Messages to the Server": a request opens an SSE stream that ends after the response', () =>
  withHttp(async (session) => {
    const answer = await session.exchange({ body: PING });
    assert.equal(answer.status, 200);
    assert.equal(answer.headers['content-type'], 'text/event-stream');
    // Settles only because the server terminates the stream.
    await answer.body;
    assert.deepEqual(session.responsesTo('p'), [{ jsonrpc: '2.0', id: 'p', result: {} }]);
  }));

test('http 2025-11-25 "Sending Messages to the Server": a notification or a response is 202 without a body', () =>
  withHttp(async (session) => {
    for (const message of [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'unasked', result: {} },
    ]) {
      const answer = await session.exchange({ body: JSON.stringify(message) });
      assert.equal(answer.status, 202);
      assert.equal(await answer.body, '');
    }
  }));

test('http 2025-11-25 "Listening for Messages from the Server": GET opens an SSE stream', () =>
  withHttp(async (session) => {
    const answer = await session.exchange({ method: 'GET' });
    assert.equal(answer.status, 200);
    assert.equal(answer.headers['content-type'], 'text/event-stream');
    answer.abort();
  }));

test('http 2025-11-25 "Sending Messages" and "Listening for Messages": an Accept header without the required types is 406', () =>
  withHttp(async (session) => {
    const headers = { accept: 'application/json' };
    for (const request of [{ body: PING }, { method: 'GET' }]) {
      assert.equal((await session.exchange({ ...request, headers })).status, 406);
    }
  }));

test('http 2025-11-25 "Session Management": initialize assigns an id of visible ASCII, new for each session', async () => {
  const ids = new Set<string>();
  for (let i = 0; i < 2; i += 1) {
    await withHttp((session) => {
      const id = session.sessionId();
      assert.match(id ?? '', /^[\x21-\x7e]+$/);
      ids.add(id ?? '');
      return Promise.resolve();
    });
  }
  assert.equal(ids.size, 2);
});

test('http 2025-11-25 "Session Management": a missing session id is 400, an unknown one 404', () =>
  withHttp(async (session) => {
    for (const request of [{ body: PING }, { method: 'GET' }, { method: 'DELETE' }]) {
      const status = async (id: string | undefined): Promise<number> =>
        (await session.exchange({ ...request, headers: { 'mcp-session-id': id } }))
          .status;
      assert.equal(await status(undefined), 400);
      assert.equal(await status('not-a-session'), 404);
    }
  }));

test('http 2025-11-25 "Session Management": DELETE ends the session, and the next client gets a new one', () =>
  withHttp(async (session) => {
    const ended = session.sessionId();
    assert.equal((await session.exchange({ method: 'DELETE' })).status, 200);

    const stale = await session.exchange({ body: PING });
    expectDeviation({
      spec: '2025-11-25 basic/transports "Session Management" (a terminated session id MUST get 404)',
      reason:
        'the transport that replaces the ended one has no session yet and SDK 1.x answers 400 "Server not initialized"',
      required: () => assert.equal(stale.status, 404),
      actual: () => assert.equal(stale.status, 400),
    });

    const next = await session.exchange({
      body: INITIALIZE,
      headers: { 'mcp-session-id': undefined, 'mcp-protocol-version': undefined },
    });
    assert.equal(next.status, 200);
    assert.notEqual(next.headers['mcp-session-id'], ended);
    // Once a new session exists, the old id gets the 404 the rule asks for.
    assert.equal((await session.exchange({ body: PING })).status, 404);
  }));

test('DEVIATION http 2025-11-25 "Streamable HTTP": a second client is refused while a session is open', () =>
  withHttp(async (session) => {
    const second = await session.exchange({
      body: INITIALIZE,
      headers: { 'mcp-session-id': undefined, 'mcp-protocol-version': undefined },
    });
    expectDeviation({
      spec: '2025-11-25 basic/transports "Streamable HTTP" (a process that can handle multiple client connections)',
      reason:
        'the server holds one SDK transport, so one session at a time, until its client sends DELETE',
      required: () => assert.equal(second.status, 200),
      actual: () => assert.equal(second.status, 400),
    });
    const { error } = JSON.parse(await second.body) as Frame;
    assert.equal(error?.code, -32600);
  }));

test('DEVIATION http 2025-11-25 "Streamable HTTP": every path is the MCP endpoint', () =>
  withHttp(async (session) => {
    const answer = await session.exchange({ body: PING, path: '/not/the/endpoint' });
    expectDeviation({
      spec: '2025-11-25 basic/transports "Streamable HTTP" (MUST provide a single HTTP endpoint path)',
      reason: 'the listener does not look at the path; it serves nothing but MCP',
      required: () => assert.equal(answer.status, 404),
      actual: () => assert.equal(answer.status, 200),
    });
  }));

for (const era of ERAS.filter((version) => version >= '2025-06-18')) {
  test(`http ${era} "Protocol Version Header": the negotiated version is served, an unsupported one is 400`, () =>
    withHttp(async (session) => {
      const status = async (version: string | undefined): Promise<number> =>
        (
          await session.exchange({
            body: PING,
            headers: { 'mcp-protocol-version': version },
          })
        ).status;
      assert.equal(await status(era), 200);
      // Without the header the server falls back to what it negotiated.
      assert.equal(await status(undefined), 200);
      // 2026-07-28 joins the supported versions with SDK v2 (wave 4).
      for (const version of ['2026-07-28', '1999-01-01', 'nonsense']) {
        assert.equal(await status(version), 400, version);
      }
    }, era));
}

test('http 2025-11-25 "Security Warning": a foreign Origin is 403, an absent one is served', () =>
  withHttp(async (session) => {
    const foreign = await session.exchange({
      body: PING,
      headers: { origin: 'https://attacker.example' },
    });
    assert.equal(foreign.status, 403);
    assert.equal(session.responsesTo('p').length, 0);
    // The rule covers "all incoming connections", so GET and DELETE as well.
    for (const method of ['GET', 'DELETE']) {
      const answer = await session.exchange({
        method,
        headers: { origin: 'https://attacker.example' },
      });
      assert.equal(answer.status, 403, method);
    }
    assert.equal((await session.exchange({ body: PING })).status, 200);
  }));

test('http 2025-11-25 "Security Warning": a rebound Host is 403, and authentication is required', () =>
  withHttp(async (session) => {
    // The page asks for Origin only; the Host check is this server's own addition
    // against the same attack.
    const rebound = await session.exchange({
      body: PING,
      headers: { host: 'attacker.example' },
    });
    assert.equal(rebound.status, 403);
    const anonymous = await session.exchange({
      body: PING,
      headers: { authorization: undefined },
    });
    assert.equal(anonymous.status, 401);
    assert.match(String(anonymous.headers['www-authenticate']), /^Bearer/);
  }));

test('http 2025-11-25 "Session Management": requests before initialize are 400', () =>
  withHttp(async (session) => {
    assert.equal((await session.exchange({ body: PING })).status, 400);
  }, null));
