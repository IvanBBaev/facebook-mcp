// Wire harness of the MCP conformance baseline (task C30, finding QA-10): the real
// `buildServer` behind the real `startTransport`, spoken to in raw JSON-RPC.
//
// No SDK `Client` on purpose: the client validates and hides exactly the frames,
// headers and status codes that `src/conformance/` pins. HTTP goes through
// `node:http` to a loopback port, so the network fence stays shut.

import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import { z } from 'zod';

import type { PackageSpec, Settings } from '../../core/index.js';
import { defineTool, startTransport } from '../../mcp/index.js';
import { buildServer } from '../../index.js';
import {
  confirmableWriteArgs,
  createCorePackage,
  executeWrite,
  gateArgs,
} from '../../tools/index.js';
import {
  makeHarness,
  probePackage,
  probeSettings,
  READ_ONLY_ANNOTATIONS,
  silentLogger,
  textResult,
  type Harness,
} from './server.js';

/** The published MCP versions this server negotiates, newest first. */
export const ERAS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
export type Era = (typeof ERAS)[number];

export const TRANSPORTS = ['stdio', 'http'] as const;
export type TransportName = (typeof TRANSPORTS)[number];

/** One JSON-RPC message, read structurally. */
export interface Frame {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

/** A frame from the server and the channel that carried it. */
export interface Received {
  readonly frame: Frame;
  readonly via: 'stdout' | 'POST' | 'GET';
}

/** An HTTP answer as of its headers; `body` settles when the server ends it. */
export interface Exchange {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Promise<string>;
  /** Drop the connection, for a stream the server keeps open. */
  readonly abort: () => void;
}

export interface ExchangeOptions {
  readonly method?: string;
  readonly path?: string;
  readonly body?: string;
  /** Merged over the defaults; `undefined` removes a default header. */
  readonly headers?: Readonly<Record<string, string | undefined>>;
}

/** What both transports offer to a test. */
export interface WireSession {
  readonly harness: Harness;
  /** Every frame the server sent, in order. */
  readonly received: readonly Received[];
  /** Send raw text as one message; does not wait for an answer. */
  sendRaw(text: string): Promise<void>;
  send(frame: Frame): Promise<void>;
  /** Send a request and wait for the response with its id. */
  request(method: string, params?: Record<string, unknown>, id?: unknown): Promise<Frame>;
  /** Send `initialize`, keep the negotiated state, send `initialized`. */
  initialize(era: string, capabilities?: Record<string, unknown>): Promise<Frame>;
  /** The first frame, past or future, that matches. */
  waitFor(match: (received: Received) => boolean): Promise<Received>;
  /** The response frames received for an id. */
  responsesTo(id: unknown): readonly Frame[];
  close(): Promise<void>;
}

/** The HTTP session also exposes the plain HTTP exchange. */
export interface HttpWireSession extends WireSession {
  exchange(options: ExchangeOptions): Promise<Exchange>;
  /** The `MCP-Session-Id` of the last `initialize`. */
  sessionId(): string | undefined;
}

/** The bearer of the HTTP sessions, a placeholder. */
export const HTTP_BEARER = 'conformance-placeholder-bearer';
const WAIT_MS = 5_000;

export const WAIT_TOOL = 'facebook_probe_wait';
export const WRITE_TOOL = 'facebook_probe_delete';

/** A tool that reports progress, then runs until released or cancelled. */
export interface WaitProbe {
  readonly packages: readonly PackageSpec[];
  /** Resolves once the handler runs and has reported its progress. */
  readonly started: Promise<void>;
  /** How the handler ended. */
  readonly outcome: Promise<'released' | 'cancelled'>;
  release(): void;
}

/** A promise settled from outside (`Promise.withResolvers` is ES2024). */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Core plus the probe package: context, failure, wait and one irreversible write. */
export function conformanceProbe(): WaitProbe {
  const started = deferred<void>();
  const outcome = deferred<'released' | 'cancelled'>();
  const wait = defineTool({
    name: WAIT_TOOL,
    description: 'Test-only: report progress, then wait to be released or cancelled.',
    inputSchema: z.object({}),
    annotations: READ_ONLY_ANNOTATIONS,
    handler: async (_input, ctx) => {
      ctx.reportProgress?.({ progress: 1, total: 2 });
      ctx.reportProgress?.({ progress: 2, total: 2, message: 'waiting' });
      ctx.signal?.addEventListener('abort', () => {
        outcome.resolve('cancelled');
      });
      started.resolve();
      return textResult({ outcome: await outcome.promise });
    },
  });
  const write = defineTool({
    name: WRITE_TOOL,
    description: 'Test-only: one irreversible write through the write gate.',
    inputSchema: z.object({
      ...confirmableWriteArgs,
      note: z.string().describe('Free text; the planned parameter.'),
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    writeTier: 'irreversible',
    handler: (input, ctx) =>
      executeWrite(ctx, {
        tool: WRITE_TOOL,
        tier: 'irreversible',
        params: { note: input.note },
        ...gateArgs(input),
        summary: `write the note "${input.note}"`,
        perform: () => Promise.resolve({ note: input.note }),
      }),
  });
  const probe = probePackage();
  return {
    packages: [
      createCorePackage({ serverVersion: '1.2.3-test', sdkVersion: '1.29.0-test' }),
      { ...probe, tools: [...probe.tools, wait, write] },
    ],
    started: started.promise,
    outcome: outcome.promise,
    release: () => {
      outcome.resolve('released');
    },
  };
}

export interface SessionOptions {
  readonly packages?: readonly PackageSpec[];
  readonly settings?: Settings;
}

/** Everything but the channel: bookkeeping of ids, frames and waiters. */
function createSession(
  harness: Harness,
  sendRaw: (text: string) => Promise<void>,
  close: () => Promise<void>,
): { session: WireSession; accept: (received: Received) => void } {
  const received: Received[] = [];
  const listeners = new Set<(received: Received) => void>();
  let nextId = 0;

  const waitFor: WireSession['waitFor'] = (match) =>
    new Promise((resolve, reject) => {
      const known = received.find(match);
      if (known !== undefined) {
        resolve(known);
        return;
      }
      const timer = setTimeout(() => {
        listeners.delete(listener);
        reject(new Error(`no such frame; received: ${JSON.stringify(received)}`));
      }, WAIT_MS);
      const listener = (next: Received): void => {
        if (!match(next)) return;
        clearTimeout(timer);
        listeners.delete(listener);
        resolve(next);
      };
      listeners.add(listener);
    });

  const isResponse = (frame: Frame): boolean => frame.method === undefined;
  const send = (frame: Frame): Promise<void> => sendRaw(JSON.stringify(frame));
  const request: WireSession['request'] = async (method, params, id = ++nextId) => {
    await send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
    return (await waitFor(({ frame }) => isResponse(frame) && frame.id === id)).frame;
  };

  return {
    accept: (next) => {
      received.push(next);
      for (const listener of [...listeners]) listener(next);
    },
    session: {
      harness,
      received,
      sendRaw,
      send,
      request,
      initialize: async (era, capabilities = {}) => {
        const answer = await request('initialize', initializeParams(era, capabilities));
        await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        return answer;
      },
      waitFor,
      responsesTo: (id) =>
        received
          .map(({ frame }) => frame)
          .filter((frame) => isResponse(frame) && frame.id === id),
      close,
    },
  };
}

/** The `initialize` parameters every session here sends. */
export function initializeParams(
  protocolVersion: string,
  capabilities: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    protocolVersion,
    capabilities,
    clientInfo: { name: 'conformance-client', version: '0.0.0' },
  };
}

function buildHarness(options: SessionOptions): Harness {
  return makeHarness({
    settings: options.settings ?? probeSettings(),
    packages: options.packages ?? conformanceProbe().packages,
  });
}

/** The real server on the real stdio transport, over in-process pipes. */
export async function openStdio(options: SessionOptions = {}): Promise<WireSession> {
  const harness = buildHarness(options);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const handle = await startTransport(
    buildServer(harness.deps),
    { ...harness.settings, transport: 'stdio' },
    { logger: silentLogger, stdin, stdout },
  );
  const { session, accept } = createSession(
    harness,
    (text) => {
      stdin.write(`${text}\n`);
      return Promise.resolve();
    },
    () => handle.close(),
  );
  let buffer = '';
  stdout.setEncoding('utf8');
  stdout.on('data', (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    // Every line must be one JSON message; a throw here fails the test run.
    for (const line of lines) accept({ frame: JSON.parse(line) as Frame, via: 'stdout' });
  });
  return session;
}

/** The real server on the real Streamable HTTP transport, on a free loopback port. */
export async function openHttp(options: SessionOptions = {}): Promise<HttpWireSession> {
  const harness = buildHarness(options);
  const handle = await startTransport(
    buildServer(harness.deps),
    {
      ...harness.settings,
      transport: 'http',
      httpToken: HTTP_BEARER,
      httpHost: '127.0.0.1',
      httpPort: 0,
    },
    { logger: silentLogger },
  );
  const port = handle.address?.port;
  assert.ok(port, 'the HTTP transport must report its port');

  let sessionId: string | undefined;
  let version: string | undefined;

  const exchange = (given: ExchangeOptions): Promise<Exchange> => {
    const method = given.method ?? 'POST';
    const headers = Object.fromEntries(
      Object.entries({
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${HTTP_BEARER}`,
        'content-type': 'application/json',
        'mcp-session-id': sessionId,
        'mcp-protocol-version': version,
        ...given.headers,
      }).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, method, path: given.path ?? '/mcp', headers },
        (res) => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: readBody(res, method === 'GET' ? 'GET' : 'POST', accept),
            abort: () => req.destroy(),
          });
        },
      );
      req.on('error', reject);
      req.end(given.body);
    });
  };

  const { session, accept } = createSession(
    harness,
    async (text) => {
      const answer = await exchange({ body: text });
      if (answer.status >= 400) {
        throw new Error(`HTTP ${String(answer.status)}: ${await answer.body}`);
      }
      const minted = answer.headers['mcp-session-id'];
      if (typeof minted === 'string') sessionId = minted;
    },
    () => handle.close(),
  );
  return {
    ...session,
    exchange,
    sessionId: () => sessionId,
    initialize: async (era, capabilities = {}) => {
      const answer = await session.request(
        'initialize',
        initializeParams(era, capabilities),
      );
      // The header exists since 2025-06-18; an older client does not send it.
      const negotiated = String(answer.result?.['protocolVersion']);
      version = negotiated >= '2025-06-18' ? negotiated : undefined;
      await session.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      return answer;
    },
  };
}

/** Read a body to its end, handing over SSE messages as they arrive. */
function readBody(
  res: IncomingMessage,
  via: 'POST' | 'GET',
  accept: (received: Received) => void,
): Promise<string> {
  const isStream = res.headers['content-type'] === 'text/event-stream';
  return new Promise((resolve) => {
    let text = '';
    let seen = 0;
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      text += chunk;
      for (let end = text.indexOf('\n\n', seen); isStream && end >= 0;) {
        const data = text
          .slice(seen, end)
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => line.slice('data: '.length))
          .join('\n');
        if (data !== '') accept({ frame: JSON.parse(data) as Frame, via });
        seen = end + 2;
        end = text.indexOf('\n\n', seen);
      }
    });
    // `close` also covers a stream cut off by `abort` or by the server's shutdown.
    res.on('error', () => undefined);
    res.on('close', () => {
      resolve(text);
    });
  });
}

/** Open a session on either transport. */
export function openSession(
  transport: TransportName,
  options: SessionOptions = {},
): Promise<WireSession> {
  return transport === 'stdio' ? openStdio(options) : openHttp(options);
}

/** A place where the server does not do what the specification says. */
export interface Deviation {
  /** Specification version, page and section. */
  readonly spec: string;
  /** Why the baseline accepts it. */
  readonly reason: string;
  /** The assertion a conforming server passes. It must fail today. */
  readonly required: () => void;
  /** What the server does instead, asserted exactly. */
  readonly actual: () => void;
}

/**
 * Pin a known deviation. It fails when the behaviour changes, and says so when
 * the server starts to conform: the deviation is then replaced by the assertion.
 */
export function expectDeviation(deviation: Deviation): void {
  let conforms = true;
  try {
    deviation.required();
  } catch (err) {
    if (!(err instanceof assert.AssertionError)) throw err;
    conforms = false;
  }
  assert.ok(
    !conforms,
    `the server now conforms to ${deviation.spec}; assert the requirement and delete this deviation (it was: ${deviation.reason})`,
  );
  deviation.actual();
}
