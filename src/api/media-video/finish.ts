// Phase 3 — finish (X10 split of `media-video.ts`).

import { errorMessageOf, uploadRefused } from '../../core/index.js';
import type { FbResponse, JsonRequest } from '../../core/index.js';
import { CREATED_NOT_READY_NOTE, VIDEO_EDGE_HOST } from './constants.js';
import {
  assertNotTerminal,
  desyncError,
  finishMayHaveLanded,
  statusVerifyTool,
  withFinishVideoId,
} from './errors.js';
import type {
  FinishVideoUploadInput,
  FinishVideoUploadResult,
  VideoUploadDeps,
} from './model.js';
import { scopeOf } from './options.js';
import { asRecord, readId } from './parse.js';
import { requireSession, requireUpdate } from './registry.js';

// ---------------------------------------------------------------------------
// Phase 3 — finish
// ---------------------------------------------------------------------------

/**
 * Close the session: `upload_phase=finish` with the description/title. Returns the
 * video id — which is NOT a promise that the video is playable or live
 * (CC-MEDIA-7); poll {@link getVideoStatus} for that.
 */
export async function finishVideoUpload(
  deps: VideoUploadDeps,
  input: FinishVideoUploadInput,
): Promise<FinishVideoUploadResult> {
  const session = requireSession(deps.sessions, input.uploadSessionId);
  assertNotTerminal(session);
  if (session.startOffset < session.totalBytes) {
    throw desyncError(
      `only ${session.startOffset} of ${session.totalBytes} byte(s) transferred`,
    );
  }

  const req: JsonRequest = {
    protocol: 'json',
    method: 'POST',
    host: VIDEO_EDGE_HOST,
    path: `/${session.pageId}/videos`,
    body: {
      upload_phase: 'finish',
      upload_session_id: session.uploadSessionId,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.published !== undefined ? { published: input.published } : {}),
      ...(input.scheduledPublishTime !== undefined
        ? { scheduled_publish_time: input.scheduledPublishTime }
        : {}),
      ...(input.targeting !== undefined ? { targeting: input.targeting } : {}),
    },
    pageId: session.pageId,
    // A lost finish answer is checked on the video status, which needs the id
    // `start` assigned; without it the transport's guidance stays neutral (C2).
    ...statusVerifyTool(session.videoId),
    ...scopeOf(input),
  };

  // Cancellation before dispatch is a known outcome. Keep the transferred
  // bytes available for an explicit finish, even if the transport ignores abort.
  input.signal?.throwIfAborted();
  // An abort listener can try to finish again before the first request
  // settles. Block re-entry now. Only a definite refusal can reopen it.
  requireUpdate(deps.sessions, input.uploadSessionId, { phase: 'finish_unconfirmed' });
  let res: FbResponse<unknown>;
  try {
    res = await deps.fbRequest<unknown>(req);
  } catch (err) {
    // The session is KEPT rather than dropped: silently re-creating it would
    // risk a duplicate video (CC-MEDIA-3). A clean rejection (4xx, or a fault
    // that provably never left the host) created nothing, so the session is
    // marked `failed` and `finish` may be re-issued without re-uploading. A
    // fault that may have landed makes it a tombstone instead: a second
    // `finish` could publish the same video twice.
    // The caller can abort with any reason, including a GraphApiError from
    // another request. Its HTTP status says nothing about this finish.
    const cancelled = input.signal?.aborted === true && err === input.signal.reason;
    deps.sessions.update(input.uploadSessionId, {
      phase: cancelled || finishMayHaveLanded(err) ? 'finish_unconfirmed' : 'failed',
      lastError: errorMessageOf(err),
    });
    if (cancelled) throw err;
    throw withFinishVideoId(err, session.videoId);
  }

  const rec = asRecord(res.data);
  const success = !uploadRefused(res.data);
  const returnedId = readId(rec?.['video_id']) ?? readId(rec?.['id']);
  // A refusal cannot redirect verification away from the reserved video.
  const videoId = success
    ? (returnedId ?? session.videoId)
    : (session.videoId ?? returnedId);
  if (videoId === undefined) {
    // The edge ANSWERED 2xx: the finish landed and may have created a video we
    // cannot name. Re-finishing could create a second one — tombstone it.
    deps.sessions.update(input.uploadSessionId, {
      phase: 'finish_unconfirmed',
      lastError: 'finish returned no video id',
    });
    throw desyncError('finish returned no video id');
  }

  // The video may exist from here on. The record is only bookkeeping. If
  // the record has gone — the TTL is measured from `updatedAt`, so a `finish`
  // issued near the end of an idle window can straddle the boundary and be
  // evicted between the entry check and this update — the caller must still be
  // handed the id. Failing with `SESSION_LOST_NOTE` would tell them to restart
  // an upload that succeeded, which is exactly the duplicate video CC-MEDIA-3
  // exists to prevent. Fall back to the snapshot taken on entry.
  const stored = deps.sessions.update(input.uploadSessionId, {
    phase: 'finished',
    videoId,
  });
  if (stored === undefined) {
    deps.logger?.warn('upload session record gone after a successful finish', {
      uploadSessionId: session.uploadSessionId,
      videoId,
    });
  }
  const finished = stored ?? session;
  deps.logger?.info('video upload finished', {
    uploadSessionId: finished.uploadSessionId,
    videoId,
    resumes: finished.resumes,
  });

  return {
    videoId,
    uploadSessionId: finished.uploadSessionId,
    totalBytes: finished.totalBytes,
    resumes: finished.resumes,
    success,
    note: CREATED_NOT_READY_NOTE,
  };
}
