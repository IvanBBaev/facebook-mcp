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
  startVideoUpload,
  STATUS_NOTES,
  uploadVideo,
} from './media-video.js';

const videoId = 'v1';
const status = { video_status: 'ready', uploading_phase: { bytes_transferred: 12 } };

const invalidPositions = [
  '0xC',
  '0b1100',
  '+12',
  '12.0',
  '1.2e1',
  '12.0000000000000001',
  '9007199254740993',
  Number.MAX_SAFE_INTEGER + 1,
  null,
];

test('a malformed start position cannot skip straight to finish', async () => {
  const fb = createFakeFbRequest();
  const clock = createFakeClock();
  const sessions = createUploadSessionRegistry({ clock });
  const deps = { fbRequest: fb.fn, clock, sessions, settings: { apiVersion: 'v25.0' } };
  const reservation = { upload_session_id: 'u1', video_id: videoId };
  const input = { pageId: 'p1', data: new Uint8Array(12) };
  await assert.rejects(
    startVideoUpload(deps, { pageId: 'p1', totalBytes: Number.MAX_SAFE_INTEGER + 1 }),
    /totalBytes/,
  );
  assert.equal(fb.calls.length, 0);
  for (const value of invalidPositions) {
    fb.enqueue(fbOk({ ...reservation, start_offset: value }));
    await assert.rejects(uploadVideo(deps, input), /unreadable start offset/);
    assert.equal(sessions.size(), 0);
  }
  assert.equal(fb.calls.length, invalidPositions.length);
  fb.enqueue(fbOk({ ...reservation, start_offset: ' 004 ', end_offset: '0x8' }));
  const opened = await startVideoUpload(deps, { pageId: 'p1', totalBytes: 12 });
  assert.equal(opened.startOffset, 4);
  assert.equal(opened.endOffset, 12);
});

test('upload status and resume probes agree on exact decimal positions', async () => {
  const fb = createFakeFbRequest();
  const deps = { fbRequest: fb.fn };
  for (const value of [...invalidPositions, ' 0012 ', 12, 0]) {
    const phase = { status: 'in_progress', bytes_transferred: value };
    const reply = fbOk({ status: { uploading_phase: phase } });
    fb.enqueue(reply).enqueue(reply);
    const current = await getVideoStatus(deps, { videoId });
    assert.ok(current.kind === 'uploading');
    const expected = invalidPositions.includes(value) ? undefined : Number(value);
    assert.equal(current.bytesTransferred, expected);
    assert.equal(await readUploadOffset(deps, { videoId }), expected);
  }
});

test('an exponent in a probe cannot acknowledge the remaining bytes', async () => {
  const fb = createFakeFbRequest();
  const clock = createFakeClock();
  const sessions = createUploadSessionRegistry({ clock });
  fb.enqueue(fbOk({ upload_session_id: 'u1', video_id: videoId, end_offset: 4 }));
  fb.enqueue(fbOk({ start_offset: 4, end_offset: 8 }));
  fb.enqueue(fbErr(new GraphApiError('interrupted', { code: 1, httpStatus: 503 })));
  fb.enqueue(fbOk({ status: { uploading_phase: { bytes_transferred: '1.2e1' } } }));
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
  const retry = fb.calls[4];
  assert.ok(retry?.protocol === 'rupload');
  assert.equal(retry.fileOffset, 4);
  assert.deepEqual(retry.chunk, data.subarray(4));
  assert.equal(result.bytesSent, data.length);
  assert.equal(fb.calls.length, 6);
});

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
