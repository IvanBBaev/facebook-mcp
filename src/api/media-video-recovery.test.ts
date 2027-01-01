import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFakeClock,
  createFakeFbRequest,
  fbErr,
  fbOk,
} from '../core/fakes/index.js';
import { GraphApiError } from '../core/index.js';
import type { FbRequest } from '../core/index.js';
import {
  createUploadSessionRegistry,
  finishVideoUpload,
  getVideoStatus,
  readUploadOffset,
  SESSION_DESYNC_NOTE,
  startVideoUpload,
  transferVideoUpload,
  uploadVideo,
} from './media-video.js';

const videoId = 'v1';
const complete = { status: 'complete', bytes_transferred: '12' };
const ready = { video_status: 'ready', uploading_phase: complete };
const expired = { ...ready, video_status: 'expired' };
const failed = { ...ready, processing_phase: { status: 'ERROR' } };

test('a terminal video status never supplies a resume position', async () => {
  const fb = createFakeFbRequest();
  const deps = { fbRequest: fb.fn };
  for (const status of [
    expired,
    failed,
    { ...ready, video_status: 'ERROR' },
    { ...ready, video_status: 'failed' },
    { ...ready, video_status: 'upload_failed' },
    { ...ready, uploading_phase: { status: 'error', bytes_transferred: 4 } },
    { ...ready, publishing_phase: { status: 'error' } },
  ]) {
    for (const body of [status, { id: videoId, status }]) {
      fb.enqueue(fbOk(body)).enqueue(fbOk(body));
      assert.equal((await getVideoStatus(deps, { videoId })).kind, 'error');
      assert.equal(await readUploadOffset(deps, { videoId }), undefined);
    }
  }
});

function interrupted(prefix: number) {
  const fb = createFakeFbRequest();
  const clock = createFakeClock();
  const sessions = createUploadSessionRegistry({ clock });
  const deps = {
    fbRequest: fb.fn,
    clock,
    sessions,
    settings: { apiVersion: 'v25.0' },
    resumeBackoffMs: 0,
  };
  const input = { pageId: 'p1', data: new Uint8Array(12) };
  const fault = new GraphApiError('interrupted', { code: 1, httpStatus: 503 });
  fb.enqueue(fbOk({ upload_session_id: 'u1', video_id: videoId, end_offset: 4 }));
  if (prefix) fb.enqueue(fbOk({ start_offset: prefix, end_offset: 8 }));
  fb.enqueue(fbErr(fault));
  return { fb, deps, input, fault };
}

test('a discarded video stops recovery before another chunk or finish', async () => {
  for (const status of [expired, failed]) {
    const prefix = status === expired ? 0 : 4;
    const { fb, deps, input, fault } = interrupted(prefix);
    fb.enqueue(fbOk({ id: videoId, status }));
    const error = await uploadVideo(deps, input).catch((err: unknown) => err);
    assert.ok(error instanceof GraphApiError);
    assert.equal(error.cause, fault);
    assert.equal(error.action?.retryable, false);
    assert.equal(error.action?.operatorText, SESSION_DESYNC_NOTE);
    assert.match(error.message, status === expired ? /'v1' expired/ : /'v1' failed/);
    assert.equal(fb.calls.length, prefix ? 4 : 3);
    assert.equal(fb.lastRequest()?.method, 'GET');
    assert.equal(deps.sessions.get('u1')?.phase, 'discarded');
    assert.equal(deps.sessions.get('u1')?.startOffset, prefix);
    const id = { uploadSessionId: 'u1' };
    await assert.rejects(
      transferVideoUpload(deps, { ...id, data: input.data }),
      /discarded/,
    );
    await assert.rejects(finishVideoUpload(deps, id), /discarded/);
    assert.equal(fb.calls.length, prefix ? 4 : 3);
  }
});

test('a late chunk receipt cannot reopen a discarded video', async () => {
  const { fb, deps, input } = interrupted(4);
  fb.enqueue(fbOk({ id: videoId, status: failed }));
  await startVideoUpload(deps, { pageId: input.pageId, totalBytes: 12 });
  const chunk = { uploadSessionId: 'u1', data: input.data };
  const stopped = assert.rejects(
    transferVideoUpload(deps, chunk),
    /failed during transfer/,
  );
  const late = createFakeFbRequest().enqueue(fbOk({ start_offset: 12 }));
  const fbRequest = async <T>(req: FbRequest) => {
    const receipt = await late.fn<T>(req);
    await stopped;
    return receipt;
  };
  await assert.rejects(transferVideoUpload({ ...deps, fbRequest }, chunk), /discarded/);
  assert.equal(late.calls.length, 1);
  assert.equal(fb.calls.length, 4);
  assert.equal(deps.sessions.get('u1')?.phase, 'discarded');
  assert.equal(deps.sessions.get('u1')?.startOffset, 4);
});

test('a terminal status for another video cannot stop this transfer', async () => {
  const { fb, deps, input } = interrupted(4);
  fb.enqueue(fbOk({ id: videoId, status: { ...expired, video_id: 'v2' } }));
  fb.enqueue(fbOk({ start_offset: 12 })).enqueue(fbOk({ success: true }));
  const result = await uploadVideo(deps, input);
  const retry = fb.calls[4];
  assert.ok(retry?.protocol === 'rupload');
  assert.equal(retry.fileOffset, 4);
  assert.equal(result.bytesSent, 12);
});

test('cancellation during the probe wins over a late expiry', async () => {
  const { fb, deps, input } = interrupted(4);
  const controller = new AbortController();
  const reason = new Error('cancel during recovery');
  fb.on(
    () => {
      controller.abort(reason);
      return true;
    },
    fbOk({ id: videoId, status: expired }),
  );
  await assert.rejects(
    uploadVideo(deps, { ...input, signal: controller.signal }),
    (err) => err === reason,
  );
  assert.equal(fb.calls.length, 4);
  assert.equal(deps.sessions.get('u1')?.phase, 'transferring');
  assert.equal(deps.sessions.get('u1')?.startOffset, 4);
});
