// Phase 1 — start (X10 split of `media-video.ts`).

import { uploadRefused } from '../../core/index.js';
import type { JsonRequest } from '../../core/index.js';
import { VIDEO_EDGE_HOST } from './constants.js';
import { desyncError, invalidInputError } from './errors.js';
import type {
  StartVideoUploadInput,
  VideoUploadDeps,
  VideoUploadSession,
} from './model.js';
import { clampWindow, normalizeChunkSize, scopeOf } from './options.js';
import { asRecord, readId, readOffset } from './parse.js';

// ---------------------------------------------------------------------------
// Phase 1 — start
// ---------------------------------------------------------------------------

/**
 * Open an upload session: `upload_phase=start` on the Page's video edge. Returns
 * the registered session, carrying the session id, the video id the edge already
 * assigned, and the first byte window the server wants.
 */
export async function startVideoUpload(
  deps: VideoUploadDeps,
  input: StartVideoUploadInput,
): Promise<VideoUploadSession> {
  if (input.pageId.trim().length === 0) {
    throw invalidInputError('pageId is required');
  }
  if (!Number.isSafeInteger(input.totalBytes) || input.totalBytes <= 0) {
    throw invalidInputError(
      `totalBytes must be a positive integer (got ${String(input.totalBytes)})`,
    );
  }

  const chunkSize = normalizeChunkSize(input.chunkSize);
  const req: JsonRequest = {
    protocol: 'json',
    method: 'POST',
    host: VIDEO_EDGE_HOST,
    path: `/${input.pageId}/videos`,
    body: {
      upload_phase: 'start',
      file_size: input.totalBytes,
      ...(input.fileName !== undefined ? { file_name: input.fileName } : {}),
    },
    pageId: input.pageId,
    ...scopeOf(input),
  };

  input.signal?.throwIfAborted();
  const res = await deps.fbRequest<unknown>(req);
  if (uploadRefused(res.data)) {
    throw desyncError('start refused the upload session');
  }
  const rec = asRecord(res.data);
  const uploadSessionId = readId(rec?.['upload_session_id']);
  if (uploadSessionId === undefined) {
    throw desyncError('start returned no upload_session_id');
  }

  // Only an absent position starts a fresh upload at byte zero. A malformed
  // position cannot prove which prefix the server already holds.
  const rawStart = rec?.['start_offset'];
  const startOffset = rawStart === undefined ? 0 : readOffset(rawStart);
  if (startOffset === undefined) throw desyncError('unreadable start offset');
  if (startOffset > input.totalBytes) {
    // Same rule as an acknowledged chunk offset (CC-MEDIA-3): a session for
    // `totalBytes` cannot start past them. Registering it would read as
    // "already transferred", so finish would close a video with none of the
    // caller's bytes while reporting them as sent.
    throw desyncError(
      `start offset ${startOffset} is past the ${input.totalBytes}-byte file end`,
    );
  }
  const endOffset = clampWindow(
    startOffset,
    readOffset(rec?.['end_offset']) ?? -1,
    input.totalBytes,
    chunkSize,
  );
  const videoId = readId(rec?.['video_id']);

  const session = deps.sessions.create({
    uploadSessionId,
    pageId: input.pageId,
    totalBytes: input.totalBytes,
    chunkSize,
    startOffset,
    endOffset,
    ...(videoId !== undefined ? { videoId } : {}),
  });

  deps.logger?.debug('video upload session started', {
    uploadSessionId,
    totalBytes: input.totalBytes,
    chunkSize,
    startOffset,
    endOffset,
  });
  return session;
}
