import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createUploadHandler } from './http-upload.js';
import { GraphApiError, type FbResponse, type RuploadRequest } from './index.js';
import { createFakeClock } from './fakes/index.js';
import { makeDeps } from '../testing/harness/http.js';
import { withFetch, type FetchMock } from '../testing/index.js';

const CHUNK = new Uint8Array([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
const REQUEST: RuploadRequest = {
  protocol: 'rupload',
  host: 'rupload',
  method: 'POST',
  path: '/video-upload/v21.0/video-id',
  fileOffset: 0,
  chunk: CHUNK,
};

// Record each server-directed wait without delaying the test or sharing a clock.
function recovery(): {
  handler: ReturnType<typeof createUploadHandler>;
  sleeps: readonly number[];
} {
  const clock = createFakeClock(0);
  const sleeps: number[] = [];
  const handler = createUploadHandler(
    makeDeps({
      clock: {
        ...clock,
        sleep: async (ms: number, signal?: AbortSignal): Promise<void> => {
          sleeps.push(ms);
          const done = clock.sleep(ms, signal);
          clock.advance(ms);
          await done;
        },
      },
    }),
  );
  return { handler, sleeps };
}

test('rupload: a 5xx end offset needs a successful probe after the named wait', async () => {
  for (const confirmed of [7, 10]) {
    await withFetch(async (mock: FetchMock) => {
      mock.enqueue({ status: 503, headers: { file_offset: '10', 'retry-after': '5' } });
      mock.enqueue({ json: { offset: confirmed } });
      if (confirmed < 10) mock.enqueue({ json: { offset: 10 } });
      const { handler, sleeps } = recovery();
      const result = await handler({
        ...REQUEST,
        acceptCompletedProbe: true,
      });
      assert.deepEqual(sleeps, [5_000]);
      assert.deepEqual(result.data, { offset: 10 });
      assert.deepEqual(
        mock.requests.map((req) => req.method),
        confirmed === 10 ? ['POST', 'GET'] : ['POST', 'GET', 'POST'],
      );
      if (confirmed < 10) {
        const last = mock.lastRequest();
        assert.ok(last?.body.kind === 'binary');
        assert.equal(last.headers['file_offset'], '7');
        assert.deepEqual(last.body.bytes, CHUNK.subarray(7));
      }
    });
  }
});

test('rupload: conflicting 503 positions need a separate receipt before resending', async () => {
  for (const offset of ['0', '6']) {
    await withFetch(async (mock: FetchMock) => {
      mock.enqueue({
        status: 503,
        headers: { file_offset: offset, 'retry-after': '5' },
        json: { offset: 7 },
      });
      mock.enqueue({ json: { offset: 3 } });
      mock.enqueue({ json: { offset: 10 } });
      const { handler, sleeps } = recovery();
      const result = await handler({
        ...REQUEST,
        acceptCompletedProbe: true,
      });
      assert.deepEqual(result.data, { offset: 10 });
      assert.deepEqual(sleeps, [5_000]);
      assert.deepEqual(
        mock.requests.map((req) => req.method),
        ['POST', 'GET', 'POST'],
      );
      const last = mock.lastRequest();
      assert.ok(last?.body.kind === 'binary');
      assert.equal(last.headers['file_offset'], '3');
      assert.deepEqual(last.body.bytes, CHUNK.subarray(3));
    });
  }
});

test('rupload: a 503 refusal cannot advance the prefix past the position a probe confirms', async () => {
  await withFetch(async (mock: FetchMock) => {
    mock.enqueue({
      status: 503,
      headers: { file_offset: '7', 'retry-after': '5' },
      json: { success: false },
    });
    mock.enqueue({ json: { offset: 2 } });
    mock.enqueue({ json: { offset: 10 } });
    const { handler, sleeps } = recovery();
    const result = await handler({
      ...REQUEST,
      acceptCompletedProbe: true,
    });
    assert.deepEqual(result.data, { offset: 10 });
    assert.deepEqual(sleeps, [5_000]);
    assert.deepEqual(
      mock.requests.map((req) => req.method),
      ['POST', 'GET', 'POST'],
    );
    const last = mock.lastRequest();
    assert.ok(last?.body.kind === 'binary');
    assert.equal(last.headers['file_offset'], '2');
    assert.deepEqual(last.body.bytes, CHUNK.subarray(2));
  });
});

test('rupload: a supplied video identity must match on the reply or probe', async () => {
  for (const probe of [false, true]) {
    await withFetch(async (mock: FetchMock) => {
      if (probe) mock.enqueue({ status: 503 });
      mock.enqueue({ json: { success: true, offset: 10, video_id: 'another-upload' } });
      const { handler } = recovery();
      await assert.rejects(
        handler({ ...REQUEST, expectedVideoId: 'video-id' }),
        (err: unknown) => {
          assert.ok(err instanceof GraphApiError);
          assert.equal(err.action?.category, 'validation');
          assert.equal(err.action?.retryable, false);
          assert.match(err.message, /named another video/);
          assert.doesNotMatch(err.message, /another-upload/);
          return true;
        },
      );
      assert.deepEqual(
        mock.requests.map((req) => req.method),
        probe ? ['POST', 'GET'] : ['POST'],
      );
    });
  }
});

test('rupload: a 503 naming another upload must be checked before using its offset', async () => {
  await withFetch(async (mock: FetchMock) => {
    mock.enqueue({
      status: 503,
      headers: { file_offset: '7', 'retry-after': '5' },
      json: { video_id: 'another-upload' },
    });
    mock.enqueue({ json: { video_id: 'video-id', offset: 2 } });
    mock.enqueue({ json: { video_id: 'video-id', offset: 10 } });
    const { handler, sleeps } = recovery();
    const result = await handler({
      ...REQUEST,
      acceptCompletedProbe: true,
      expectedVideoId: 'video-id',
    });
    assert.deepEqual(result.data, { video_id: 'video-id', offset: 10 });
    assert.deepEqual(sleeps, [5_000]);
    assert.deepEqual(
      mock.requests.map((req) => req.method),
      ['POST', 'GET', 'POST'],
    );
    const last = mock.lastRequest();
    assert.ok(last?.body.kind === 'binary');
    assert.equal(last.headers['file_offset'], '2');
    assert.deepEqual(last.body.bytes, CHUNK.subarray(2));
  });
});

test('rupload: a probe can name a separate wait before the remaining bytes are resent', async () => {
  for (const wait of [7, 120]) {
    await withFetch(async (mock: FetchMock) => {
      mock.enqueue({ status: 503, headers: { 'retry-after': '5' } });
      mock.enqueue({ json: { offset: 4 }, headers: { 'retry-after': String(wait) } });
      mock.enqueue({ json: { offset: 10 } });
      const { handler, sleeps } = recovery();
      const run = handler({ ...REQUEST, acceptCompletedProbe: true });
      if (wait === 120) {
        await assert.rejects(run, (err: unknown) => {
          assert.ok(err instanceof GraphApiError);
          assert.equal(err.action?.retryAfterMs, 120_000);
          assert.equal(err.action?.retryable, true);
          return true;
        });
        assert.deepEqual(sleeps, [5_000]);
        assert.deepEqual(
          mock.requests.map((req) => req.method),
          ['POST', 'GET'],
        );
      } else {
        assert.deepEqual((await run).data, { offset: 10 });
        assert.deepEqual(sleeps, [5_000, 7_000]);
        const sent = mock.lastRequest();
        assert.ok(sent?.body.kind === 'binary');
        assert.equal(sent.headers['file_offset'], '4');
        assert.deepEqual(sent.body.bytes, CHUNK.subarray(4));
      }
    });
  }
});

test('rupload: a refusing probe cannot skip a prefix or the whole chunk', async () => {
  for (const response of [
    { json: false, headers: { file_offset: '3' } },
    { json: { success: false, offset: 3 } },
    { json: { success: 'false', offset: 10 } },
  ]) {
    await withFetch(async (mock: FetchMock) => {
      mock.enqueue({ status: 503 });
      mock.enqueue(response);
      const { handler } = recovery();
      await assert.rejects(
        handler({ ...REQUEST, acceptCompletedProbe: true }),
        (err: unknown) => {
          assert.ok(err instanceof GraphApiError);
          assert.equal(err.action?.category, 'validation');
          assert.equal(err.action?.retryable, false);
          assert.match(err.message, /upload session refused bytes/);
          return true;
        },
      );
      assert.deepEqual(
        mock.requests.map((req) => req.method),
        ['POST', 'GET'],
      );
    });
  }
});

test('rupload: a failed probe cannot confirm an end offset from a server error', async () => {
  await withFetch(async (mock: FetchMock) => {
    mock.enqueue({ status: 503, json: { offset: 10 } });
    mock.enqueue({ status: 503, headers: { file_offset: '10', 'retry-after': '90' } });
    const { handler } = recovery();
    await assert.rejects(
      handler({ ...REQUEST, acceptCompletedProbe: true }),
      (err: unknown) => {
        assert.ok(err instanceof GraphApiError);
        assert.equal(err.httpStatus, 503);
        assert.equal(err.action?.retryAfterMs, 90_000);
        return true;
      },
    );
    assert.deepEqual(
      mock.requests.map((req) => req.method),
      ['POST', 'GET'],
    );
  });
});

test('rupload: a 5xx resend honors the Retry-After the server named', async () => {
  await withFetch(async (mock: FetchMock) => {
    mock.enqueue({ status: 503, headers: { file_offset: '3', 'retry-after': '3' } });
    mock.enqueue({ json: { h: 'done' } });
    const { handler, sleeps } = recovery();

    const res: FbResponse<{ h: string }> = await handler({ ...REQUEST });

    assert.deepEqual(res.data, { h: 'done' });
    assert.deepEqual(sleeps, [3_000]);
  });
});

test('rupload: the resume budget is not burned in milliseconds — successive 5xx resends back off and grow', async () => {
  await withFetch(async (mock: FetchMock) => {
    for (let i = 0; i < 3; i += 1) {
      mock.enqueue({ status: 503, headers: { file_offset: '0' } });
    }
    mock.enqueue({ json: { h: 'done' } });
    const { handler, sleeps } = recovery();

    await handler({ ...REQUEST });

    assert.equal(sleeps.length, 3);
    for (let i = 1; i < sleeps.length; i += 1) {
      assert.ok(
        (sleeps[i] ?? 0) > (sleeps[i - 1] ?? 0),
        `sleeps not growing: ${sleeps.join(',')}`,
      );
    }
  });
});

test('rupload: a Retry-After longer than the in-call backoff cap surfaces at once with that wait', async () => {
  await withFetch(async (mock: FetchMock) => {
    // An hour-long maintenance window: sleeping through it inside one chunk POST
    // (holding a host slot) is wrong, and resending into it is pointless.
    mock.enqueue({ status: 503, headers: { file_offset: '3', 'retry-after': '3600' } });
    const { handler, sleeps } = recovery();

    await assert.rejects(handler({ ...REQUEST }), (err: unknown) => {
      assert.ok(err instanceof GraphApiError);
      assert.equal(err.action?.retryable, true);
      assert.equal(err.action?.retryAfterMs, 3_600_000);
      return true;
    });
    assert.equal(mock.requests.length, 1, 'no resend into a named hour-long wait');
    assert.deepEqual(sleeps, []);
  });
});

test('rupload: a complete probe observes its own wait before the next operation', async () => {
  for (const seconds of [3, 120]) {
    await withFetch(async (mock: FetchMock) => {
      mock.enqueue({ status: 503, headers: { 'retry-after': '5' } });
      mock.enqueue({ json: { offset: 10 }, headers: { 'retry-after': String(seconds) } });
      const { handler, sleeps } = recovery();
      const pending = handler({ ...REQUEST, acceptCompletedProbe: true });
      if (seconds === 120) {
        await assert.rejects(pending, (err: unknown) => {
          assert.ok(err instanceof GraphApiError);
          assert.equal(err.action?.retryAfterMs, 120_000);
          return true;
        });
        assert.deepEqual(sleeps, [5_000]);
      } else {
        assert.deepEqual((await pending).data, { offset: 10 });
        assert.deepEqual(sleeps, [5_000, 3_000]);
      }
      assert.deepEqual(
        mock.requests.map((req) => req.method),
        ['POST', 'GET'],
      );
    });
  }
});

test('rupload: a refusal after a tail retry compares against the most recent POST', async () => {
  for (const position of [5, 7, 8]) {
    await withFetch(async (mock: FetchMock) => {
      mock.enqueue({ status: 503, headers: { file_offset: '7' } });
      mock.enqueue({ status: 503 });
      mock.enqueue({ json: { success: false, offset: position } });
      mock.enqueue({ json: { offset: 10 } });
      const { handler } = recovery();
      const pending = handler({ ...REQUEST, acceptCompletedProbe: true });
      if (position === 8) {
        await assert.rejects(pending, /upload session refused bytes/);
        assert.equal(mock.requests.length, 3);
      } else {
        assert.deepEqual((await pending).data, { offset: 10 });
        assert.deepEqual(
          mock.requests.map((req) => req.method),
          ['POST', 'POST', 'GET', 'POST'],
        );
        const last = mock.lastRequest();
        assert.ok(last?.body.kind === 'binary');
        assert.equal(last.headers['file_offset'], String(position));
        assert.deepEqual(last.body.bytes, CHUNK.subarray(position));
      }
    });
  }
});
