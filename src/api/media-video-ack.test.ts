import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeClock, createFakeFbRequest, fbOk } from '../core/fakes/index.js';
import { createUploadSessionRegistry, uploadVideo } from './media-video.js';

function upload() {
  const fb = createFakeFbRequest();
  const clock = createFakeClock();
  const sessions = createUploadSessionRegistry({ clock });
  fb.enqueue(fbOk({ upload_session_id: 'u1', video_id: 'v1', end_offset: 4 }));
  fb.enqueue(fbOk({ start_offset: '4', end_offset: '12' }));
  return {
    fb,
    sessions,
    run: () =>
      uploadVideo(
        { fbRequest: fb.fn, clock, sessions, settings: { apiVersion: 'v25.0' } },
        { pageId: 'p1', data: new Uint8Array(12) },
      ),
  };
}

test('a malformed or conflicting receipt cannot finish a Page video', async () => {
  for (const receipt of [
    fbOk({ start_offset: null, success: true }),
    fbOk({ offset: 7.5 }),
    fbOk({}, { 'upload-offset': '12.0' }),
    fbOk({ start_offset: '8' }, { file_offset: '12' }),
    fbOk({ file_offset: 12, offset: '8' }),
    fbOk({}, { 'upload-offset': '8', offset: '12' }),
  ]) {
    const { fb, sessions, run } = upload();
    fb.enqueue(receipt).enqueue(fbOk({ success: true }));
    await assert.rejects(run(), /unreadable or conflicting upload offsets/);
    assert.equal(fb.calls.length, 3);
    assert.equal(sessions.get('u1')?.startOffset, 4);
    assert.equal(sessions.get('u1')?.phase, 'failed');
  }
});

test('equivalent positions and valid fallback positions still confirm a chunk', async () => {
  for (const receipt of [
    fbOk({ start_offset: '012', offset: 12 }, { file_offset: '12' }),
    fbOk({ offset: 12 }, { file_offset: 'unavailable' }),
    fbOk({ success: true }),
  ]) {
    const { fb, run } = upload();
    fb.enqueue(receipt).enqueue(fbOk({ success: true }));
    const result = await run();
    assert.equal(fb.calls.length, 4);
    assert.equal(result.bytesSent, 12);
    assert.equal(result.videoId, 'v1');
  }
});
