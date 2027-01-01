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
  getVideoStatus,
  readUploadOffset,
  STATUS_NOTES,
  uploadVideo,
} from './media-video.js';

const videoId = 'v1';
const status = { video_status: 'ready', uploading_phase: { bytes_transferred: 12 } };

test('a different video cannot confirm readiness or a resume position', async () => {
  const fb = createFakeFbRequest();
  const deps = { fbRequest: fb.fn };
  for (const payload of [
    { id: 'v2', status },
    { id: 1, status },
    { id: null, status },
    { video_id: 'v2', status },
    { id: videoId, video_id: 'v2', status },
    { id: videoId, status: { ...status, video_id: 'v2' } },
    { status: { ...status, id: 'v2' } },
  ]) {
    const reply = fbOk(payload);
    fb.enqueue(reply).enqueue(reply);
    assert.deepEqual(await getVideoStatus(deps, { videoId }), {
      kind: 'processing',
      videoId,
      note: STATUS_NOTES.unknown,
    });
    assert.equal(await readUploadOffset(deps, { videoId }), undefined);
  }
  const matching = { id: videoId, video_id: videoId, status };
  for (const payload of [status, { status }, matching]) {
    fb.enqueue(fbOk(payload)).enqueue(fbOk(payload));
    assert.equal((await getVideoStatus(deps, { videoId })).kind, 'ready');
    assert.equal(await readUploadOffset(deps, { videoId }), 12);
  }
});

test('a foreign offset cannot send a stalled upload straight to finish', async () => {
  const fb = createFakeFbRequest();
  const clock = createFakeClock();
  const sessions = createUploadSessionRegistry({ clock });
  fb.enqueue(fbOk({ upload_session_id: 'u1', video_id: videoId, end_offset: 4 }));
  fb.enqueue(fbErr(new GraphApiError('interrupted', { code: 1, httpStatus: 503 })));
  fb.enqueue(fbOk({ id: 'v2', status }));
  fb.enqueue(fbOk({ start_offset: 12 }));
  fb.enqueue(fbOk({ success: true }));
  const data = Uint8Array.from({ length: 12 }, (_, i) => i);
  const result = await uploadVideo(
    {
      fbRequest: fb.fn,
      clock,
      sessions,
      settings: { apiVersion: 'v25.0' },
      resumeBackoffMs: 0,
    },
    { pageId: 'p1', data },
  );
  const retry = fb.calls[3];
  assert.ok(retry?.protocol === 'rupload');
  assert.equal(retry.expectedVideoId, videoId);
  assert.equal(retry.acceptCompletedProbe, true);
  assert.equal(retry.fileOffset, 0);
  assert.deepEqual(retry.chunk, data);
  assert.equal(fb.calls.length, 5);
  assert.equal(result.videoId, videoId);
  assert.equal(result.bytesSent, data.length);
});

test('a chunk receipt for another video cannot advance the reservation', async () => {
  const fb = createFakeFbRequest();
  const clock = createFakeClock();
  const sessions = createUploadSessionRegistry({ clock });
  fb.enqueue(fbOk({ upload_session_id: 'u1', video_id: videoId, end_offset: 4 }));
  fb.enqueue(fbOk({ video_id: videoId, start_offset: 4 }));
  fb.enqueue(fbOk({ video_id: 'v2', start_offset: 12, success: true }));
  await assert.rejects(
    uploadVideo(
      { fbRequest: fb.fn, clock, sessions, settings: { apiVersion: 'v25.0' } },
      { pageId: 'p1', data: new Uint8Array(12) },
    ),
    /named another video/,
  );
  assert.equal(fb.calls.length, 3);
  const first = fb.calls[1];
  assert.ok(first?.protocol === 'rupload');
  assert.equal(first.expectedVideoId, videoId);
  assert.equal(first.acceptCompletedProbe, true);
  assert.equal(sessions.get('u1')?.startOffset, 4);
  assert.equal(sessions.get('u1')?.phase, 'failed');
});
