import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFakeClock,
  createFakeFbRequest,
  fbErr,
  fbOk,
} from '../core/fakes/index.js';
import { GraphApiError } from '../core/index.js';
import {
  createUploadSessionRegistry,
  finishVideoUpload,
  transferVideoUpload,
  uploadVideo,
} from './media-video.js';

function setup() {
  const fb = createFakeFbRequest();
  const clock = createFakeClock();
  const sessions = createUploadSessionRegistry({ clock });
  const cancel = new AbortController();
  const deps = {
    fbRequest: fb.fn,
    clock,
    sessions,
    settings: { apiVersion: 'v25.0' },
    resumeBackoffMs: 0,
  };
  const input = { pageId: 'p1', data: new Uint8Array(8), signal: cancel.signal };
  return { fb, cancel, deps, input };
}

const start = fbOk({ upload_session_id: 'u1', video_id: 'v1', end_offset: 4 });

function cancelOnDispatch(cancel: AbortController, reason: Error) {
  return () => {
    cancel.abort(reason);
    return true;
  };
}

test('cancelling before reservation or before transfer sends no new request', async () => {
  for (const beforeStart of [true, false]) {
    const { fb, cancel, deps, input } = setup();
    const reason = new Error('cancel upload');
    if (beforeStart) cancel.abort(reason);
    fb.on(cancelOnDispatch(cancel, reason), start);
    await assert.rejects(uploadVideo(deps, input), (err) => err === reason);
    assert.equal(fb.calls.length, beforeStart ? 0 : 1);
    assert.equal(deps.sessions.get('u1')?.phase, beforeStart ? undefined : 'started');
  }
});

test('cancelling at progress preserves the receipt and skips the next request', async () => {
  for (const stopAt of [4, 8]) {
    const { fb, cancel, deps, input } = setup();
    fb.enqueue(start)
      .enqueue(fbOk({ offset: 4 }))
      .enqueue(fbOk({ offset: 8 }));
    fb.enqueue(fbOk({ success: true }));
    await assert.rejects(
      uploadVideo(deps, {
        ...input,
        onProgress: (sent) => {
          if (sent === stopAt) cancel.abort();
        },
      }),
      { name: 'AbortError' },
    );
    assert.equal(fb.calls.length, stopAt === 4 ? 2 : 3);
    assert.equal(deps.sessions.get('u1')?.startOffset, stopAt);
    if (stopAt === 8) {
      assert.equal(deps.sessions.get('u1')?.phase, 'transferred');
      const result = await finishVideoUpload(deps, { uploadSessionId: 'u1' });
      assert.equal(result.videoId, 'v1');
      assert.equal(fb.calls.length, 4);
    }
  }
});

test('cancellation keeps the rewind window without consuming a retry', async () => {
  for (const maxResumeAttempts of [0, 1]) {
    const { fb, cancel, deps, input } = setup();
    const reason = new Error('cancel during rewind');
    const data = Uint8Array.of(0, 1, 2, 3, 4, 5, 6, 7);
    fb.enqueue(start).enqueue(fbOk({ offset: 4 }));
    fb.on(cancelOnDispatch(cancel, reason), fbOk({ offset: 1, end_offset: 3 }), 1);
    await assert.rejects(
      uploadVideo({ ...deps, maxResumeAttempts }, { ...input, data }),
      (err) => err === reason,
    );
    assert.equal(fb.calls.length, 3);
    const session = deps.sessions.get('u1');
    assert.equal(session?.phase, 'transferring');
    assert.equal(session?.resumes, 0);
    assert.equal(session?.startOffset, 1);
    assert.equal(session?.endOffset, 3);

    fb.enqueue(fbOk({ offset: 3, end_offset: 8 })).enqueue(fbOk({ offset: 8 }));
    const done = await transferVideoUpload(deps, { uploadSessionId: 'u1', data });
    const retry = fb.calls[3];
    assert.ok(retry?.protocol === 'rupload');
    assert.equal(retry.fileOffset, 1);
    assert.deepEqual(retry.chunk, data.subarray(1, 3));
    assert.equal(done.phase, 'transferred');
    assert.equal(done.resumes, 0);
  }
});

test('a stalled chunk keeps its range on automatic and explicit retries', async () => {
  for (const maxResumeAttempts of [0, 1]) {
    for (const end of [6, undefined, 9]) {
      const { fb, deps, input } = setup();
      const data = Uint8Array.of(0, 1, 2, 3, 4, 5, 6, 7);
      const expected = end === 6 ? 6 : 7;
      const id = { uploadSessionId: 'u1' };
      fb.enqueue(start)
        .enqueue(fbOk({ offset: 4, end_offset: 7 }))
        .enqueue(fbOk({ offset: 4, end_offset: end }));
      // With no new offset, this receipt confirms exactly the bytes retried.
      fb.enqueue(fbOk({ success: true }))
        .enqueue(fbOk({ offset: 8 }))
        .enqueue(fbOk({ success: true }));
      const pending = uploadVideo({ ...deps, maxResumeAttempts }, { ...input, data });
      if (maxResumeAttempts === 0) {
        await assert.rejects(pending, /stuck at 4 of 8/);
        assert.equal(fb.calls.length, 3);
        const stopped = deps.sessions.get('u1');
        assert.equal(stopped?.phase, 'failed');
        assert.equal(stopped?.startOffset, 4);
        assert.equal(stopped?.endOffset, expected);
        await transferVideoUpload(deps, { ...id, data });
        await finishVideoUpload(deps, id);
      } else {
        await pending;
      }

      const retry = fb.calls[3];
      const tail = fb.calls[4];
      assert.ok(retry?.protocol === 'rupload' && tail?.protocol === 'rupload');
      assert.equal(retry.fileOffset, 4);
      assert.deepEqual(retry.chunk, data.subarray(4, expected));
      assert.equal(tail.fileOffset, expected);
      assert.deepEqual(tail.chunk, data.subarray(expected));
      assert.equal(deps.sessions.get('u1')?.resumes, maxResumeAttempts);
      assert.equal(deps.sessions.get('u1')?.phase, 'finished');
      assert.equal(fb.calls.length, 6);
    }
  }
});

test('a probe keeps the narrowed retry window only at the same offset', async () => {
  for (const offset of [4, 5]) {
    const { fb, deps, input } = setup();
    const data = Uint8Array.of(0, 1, 2, 3, 4, 5, 6, 7);
    const status = { uploading_phase: { bytes_transferred: offset } };
    fb.enqueue(start)
      .enqueue(fbOk({ offset: 4, end_offset: 7 }))
      .enqueue(fbOk({ offset: 4, end_offset: 6 }))
      .enqueue(fbErr(new GraphApiError('interrupted', { code: 1, httpStatus: 503 })))
      .enqueue(fbOk({ id: 'v1', status }))
      .enqueue(fbOk({ success: true }));
    // The offset-free receipt acknowledges the retry and nothing beyond it.
    if (offset === 4) fb.enqueue(fbOk({ offset: 8 }));
    fb.enqueue(fbOk({ success: true }));

    const options = { ...deps, maxResumeAttempts: 2 };
    const result = await uploadVideo(options, { ...input, data });
    const failed = fb.calls[3];
    const probe = fb.calls[4];
    const retry = fb.calls[5];
    assert.ok(failed?.protocol === 'rupload' && retry?.protocol === 'rupload');
    assert.deepEqual(failed.chunk, data.subarray(4, 6));
    assert.ok(probe?.protocol === 'json' && probe.method === 'GET');
    assert.equal(probe.path, '/v1');
    assert.equal(retry.fileOffset, offset);
    assert.deepEqual(retry.chunk, data.subarray(offset, offset === 4 ? 6 : 8));
    if (offset === 4) {
      const tail = fb.calls[6];
      assert.ok(tail?.protocol === 'rupload');
      assert.equal(tail.fileOffset, 6);
      assert.deepEqual(tail.chunk, data.subarray(6));
    }
    const finish = fb.calls.at(-1);
    assert.ok(finish?.protocol === 'json' && finish.body?.['upload_phase'] === 'finish');
    assert.equal(fb.calls.length, offset === 4 ? 8 : 7);
    assert.equal(result.bytesSent, 8);
    assert.equal(deps.sessions.get('u1')?.resumes, 2);
    assert.equal(deps.sessions.get('u1')?.phase, 'finished');
  }
});

test('an explicit retry keeps the probed window after cancellation', async () => {
  for (const offset of [4, 5]) {
    const { fb, cancel, deps, input } = setup();
    const reason = new Error('cancel during probe');
    const data = Uint8Array.of(0, 1, 2, 3, 4, 5, 6, 7);
    const status = { uploading_phase: { bytes_transferred: offset } };
    fb.enqueue(start)
      .enqueue(fbOk({ offset: 4, end_offset: 7 }))
      .enqueue(fbOk({ offset: 4, end_offset: 6 }))
      .enqueue(fbErr(new GraphApiError('interrupted', { code: 1, httpStatus: 503 })));
    fb.on(cancelOnDispatch(cancel, reason), fbOk({ id: 'v1', status }), 1);

    await assert.rejects(
      uploadVideo({ ...deps, maxResumeAttempts: 2 }, { ...input, data }),
      (err) => err === reason,
    );
    assert.equal(fb.calls.length, 5);
    const stopped = deps.sessions.get('u1');
    const expectedEnd = offset === 4 ? 6 : 8;
    assert.equal(stopped?.startOffset, offset);
    assert.equal(stopped?.endOffset, expectedEnd);
    assert.equal(stopped?.resumes, 2);

    fb.enqueue(fbOk({ success: true }));
    if (offset === 4) fb.enqueue(fbOk({ offset: 8 }));
    const done = await transferVideoUpload(deps, { uploadSessionId: 'u1', data });
    const retry = fb.calls[5];
    assert.ok(retry?.protocol === 'rupload');
    assert.equal(retry.fileOffset, offset);
    assert.deepEqual(retry.chunk, data.subarray(offset, expectedEnd));
    assert.equal(done.phase, 'transferred');
    assert.equal(done.resumes, 2);
  }
});

test('cancelling on a stall keeps the new end without charging a retry', async () => {
  for (const maxResumeAttempts of [0, 1]) {
    const { fb, cancel, deps, input } = setup();
    const reason = new Error('cancel during stall');
    fb.enqueue(start).enqueue(fbOk({ offset: 4 }));
    fb.on(cancelOnDispatch(cancel, reason), fbOk({ offset: 4, end_offset: 6 }), 1);
    await assert.rejects(
      uploadVideo({ ...deps, maxResumeAttempts }, input),
      (err) => err === reason,
    );
    const stopped = deps.sessions.get('u1');
    assert.equal(stopped?.phase, 'transferring');
    assert.equal(stopped?.startOffset, 4);
    assert.equal(stopped?.endOffset, 6);
    assert.equal(stopped?.resumes, 0);
    assert.equal(fb.calls.length, 3);
  }
});

test('a custom cancellation reason cannot trigger a retry or a second finish', async () => {
  for (const finishing of [false, true]) {
    const { fb, cancel, deps, input } = setup();
    const reason = new GraphApiError('caller cancelled', {
      code: 1,
      httpStatus: finishing ? 400 : 503,
    });
    fb.enqueue(start);
    if (finishing) fb.enqueue(fbOk({ offset: 4 })).enqueue(fbOk({ offset: 8 }));
    fb.on(cancelOnDispatch(cancel, reason), fbErr(reason));
    await assert.rejects(uploadVideo(deps, input), (err) => err === reason);
    const session = deps.sessions.get('u1');
    assert.equal(session?.phase, finishing ? 'finish_unconfirmed' : 'transferring');
    assert.equal(session?.resumes, 0);
    if (finishing) {
      await assert.rejects(
        finishVideoUpload(deps, { uploadSessionId: 'u1' }),
        /finish of unknown outcome/,
      );
    }
    assert.equal(fb.calls.length, finishing ? 4 : 2);
  }
});

test('a concurrent finish cannot race a pending cancellation', async () => {
  const { fb, cancel, deps, input } = setup();
  const id = { uploadSessionId: 'u1' };
  deps.sessions.create({
    ...id,
    pageId: input.pageId,
    videoId: 'v1',
    totalBytes: 8,
    chunkSize: 8,
    startOffset: 8,
  });
  const reason = new Error('cancel during finish');
  fb.on(cancelOnDispatch(cancel, reason), fbErr(reason));
  const first = finishVideoUpload(deps, { ...id, signal: cancel.signal });
  const duplicate = finishVideoUpload(deps, id);
  const replay = transferVideoUpload(deps, { ...id, data: input.data });
  await Promise.all([
    assert.rejects(first, (err) => err === reason),
    assert.rejects(duplicate, /finish of unknown outcome/),
    assert.rejects(replay, /finish of unknown outcome/),
  ]);
  assert.equal(fb.calls.length, 1);
  assert.equal(deps.sessions.get('u1')?.phase, 'finish_unconfirmed');
});

test('late chunks cannot reopen a finish started at final progress', async () => {
  for (const late of [fbOk({ offset: 8 }), fbErr(new Error('late chunk'))]) {
    const { fb, deps, input } = setup();
    const id = { uploadSessionId: 'u1' };
    deps.sessions.create({
      ...id,
      pageId: input.pageId,
      videoId: 'v1',
      totalBytes: 8,
      chunkSize: 8,
    });
    fb.enqueue(fbOk({ offset: 8 }))
      .enqueue(late)
      .enqueue(fbOk({ success: true }));
    const finishes: ReturnType<typeof finishVideoUpload>[] = [];
    const first = transferVideoUpload(deps, {
      ...id,
      data: input.data,
      onProgress: () => {
        finishes.push(finishVideoUpload(deps, id));
      },
    });
    const second = transferVideoUpload(deps, { ...id, data: input.data });
    await Promise.all([first, assert.rejects(second, /finish of unknown outcome/)]);
    const [finish] = await Promise.all(finishes);
    assert.equal(finish?.videoId, 'v1');
    assert.equal(fb.calls.length, 3);
    assert.equal(deps.sessions.get('u1')?.phase, 'finished');
  }
});
