// Video status probe and server offset read (X10 split of `media-video.ts`).

import { errorMessageOf, matchesUploadVideo } from '../../core/index.js';
import type { JsonRequest } from '../../core/index.js';
import { STATUS_HOST, STATUS_NOTES, VIDEO_STATUS_FIELDS } from './constants.js';
import { invalidInputError } from './errors.js';
import type { VideoStatus, VideoStatusDeps, VideoStatusInput } from './model.js';
import { scopeOf } from './options.js';
import { asRecord, readOffset } from './parse.js';

// ---------------------------------------------------------------------------
// Status probe (CC-MEDIA-7) — a finished upload is not a published video
// ---------------------------------------------------------------------------

const STATUS_KEYS = [
  'video_status',
  'uploading_phase',
  'processing_phase',
  'publishing_phase',
] as const;

function matchesStatus(rec: Record<string, unknown>, videoId: string): boolean {
  return (!('id' in rec) || rec['id'] === videoId) && matchesUploadVideo(rec, videoId);
}

/**
 * Locate the `status` object in a probe response. Accepts either the full node
 * body (`{id, status: {...}}`) or a bare status object, so the mapping is usable
 * on whatever shape a caller already has.
 */
function statusRecord(
  videoId: string,
  raw: unknown,
): Record<string, unknown> | undefined {
  const rec = asRecord(raw);
  if (rec === undefined) return undefined;
  // A bare status is valid, but an explicit node identity must be ours.
  // Otherwise its bytes_transferred could skip the rest of this upload.
  if (!matchesStatus(rec, videoId)) return undefined;
  const nested = asRecord(rec['status']);
  if (nested !== undefined) return matchesStatus(nested, videoId) ? nested : undefined;
  return STATUS_KEYS.some((key) => key in rec) ? rec : undefined;
}

/** First human-readable error message a phase carries (`errors[]` or `error`). */
function phaseErrorMessage(phase: unknown): string | undefined {
  const rec = asRecord(phase);
  if (rec === undefined) return undefined;
  const errors = rec['errors'];
  if (Array.isArray(errors)) {
    for (const entry of errors) {
      const message = asRecord(entry)?.['message'];
      if (typeof message === 'string' && message.length > 0) return message;
    }
  }
  const single = asRecord(rec['error'])?.['message'];
  if (typeof single === 'string' && single.length > 0) return single;
  return undefined;
}

function phaseStatus(phase: unknown): string | undefined {
  const raw = asRecord(phase)?.['status'];
  return typeof raw === 'string' ? raw.toLowerCase() : undefined;
}

function readBytesTransferred(uploading: unknown): number | undefined {
  return readOffset(asRecord(uploading)?.['bytes_transferred']);
}

/** Polling and recovery must agree when a phase error overrides a ready flag. */
function inspectStatus(status: Record<string, unknown>) {
  const videoStatus =
    typeof status['video_status'] === 'string'
      ? status['video_status'].toLowerCase()
      : undefined;
  const uploading = status['uploading_phase'];
  const processing = status['processing_phase'];
  const publishing = status['publishing_phase'];

  // `expired` is terminal too: Meta discarded the video (typically an upload
  // session that was never finished). It must not read as `processing`, which
  // would send the caller polling a node that can never become ready.
  const expired = videoStatus === 'expired';
  const failed =
    expired ||
    videoStatus === 'error' ||
    videoStatus === 'upload_failed' ||
    videoStatus === 'failed' ||
    phaseStatus(uploading) === 'error' ||
    phaseStatus(processing) === 'error' ||
    phaseStatus(publishing) === 'error';
  return { videoStatus, uploading, processing, publishing, expired, failed };
}

/**
 * Map a raw `status` payload onto the four states a caller must distinguish.
 * Pure, so every branch is testable without a wire call.
 *
 * Precedence (deliberate): an error in ANY phase wins, because a failed video
 * that still reports `processing` elsewhere must not read as "in progress". Then
 * `ready`, then an explicitly in-flight upload, and finally `processing` as the
 * safe default — an unrecognized or missing status means "poll again", never
 * "done" (CC-MEDIA-7 / CC-NET-2).
 */
export function mapVideoStatus(videoId: string, raw: unknown): VideoStatus {
  const status = statusRecord(videoId, raw);
  if (status === undefined) {
    return { kind: 'processing', videoId, note: STATUS_NOTES.unknown };
  }
  const { videoStatus, uploading, processing, publishing, expired, failed } =
    inspectStatus(status);
  if (failed) {
    const message =
      phaseErrorMessage(processing) ??
      phaseErrorMessage(uploading) ??
      phaseErrorMessage(publishing) ??
      (expired
        ? 'video expired — Meta discarded it before it was finished; upload it again'
        : 'video upload or processing failed');
    return { kind: 'error', videoId, message, note: STATUS_NOTES.error };
  }

  if (videoStatus === 'ready' || phaseStatus(processing) === 'complete') {
    const publishStatus =
      asRecord(publishing)?.['publish_status'] ?? phaseStatus(publishing);
    return {
      kind: 'ready',
      videoId,
      ...(typeof publishStatus === 'string' ? { publishStatus } : {}),
      note: STATUS_NOTES.ready,
    };
  }

  const uploadingStatus = phaseStatus(uploading);
  if (uploadingStatus === 'not_started' || uploadingStatus === 'in_progress') {
    const bytesTransferred = readBytesTransferred(uploading);
    return {
      kind: 'uploading',
      videoId,
      ...(bytesTransferred !== undefined ? { bytesTransferred } : {}),
      note: STATUS_NOTES.uploading,
    };
  }

  // Still `processing` (poll again, never "done"), but the PROCESSING note is a
  // claim — only make it when the payload actually says so. A status object
  // carrying nothing recognized (empty, or a `video_status` Meta added later)
  // gets the note written for exactly that case.
  const processingStatus = phaseStatus(processing);
  const saysProcessing =
    videoStatus === 'processing' ||
    processingStatus === 'in_progress' ||
    processingStatus === 'not_started' ||
    uploadingStatus === 'complete';
  return {
    kind: 'processing',
    videoId,
    note: saysProcessing ? STATUS_NOTES.processing : STATUS_NOTES.unknown,
  };
}

/** `GET /{video-id}?fields=status` — the one wire call both probes share. */
async function fetchVideoStatus(
  deps: VideoStatusDeps,
  input: VideoStatusInput,
): Promise<unknown> {
  if (input.videoId.trim().length === 0) {
    throw invalidInputError('videoId is required');
  }
  const req: JsonRequest = {
    protocol: 'json',
    method: 'GET',
    host: STATUS_HOST,
    path: `/${input.videoId}`,
    params: { fields: VIDEO_STATUS_FIELDS },
    ...(input.pageId !== undefined ? { pageId: input.pageId } : {}),
    ...scopeOf(input),
  };
  const res = await deps.fbRequest<unknown>(req);
  return res.data;
}

/**
 * Read a video's status. Separate from the upload phases on purpose: a finished
 * upload is not a published video, so the caller must be able to poll
 * (CC-MEDIA-3/-7).
 */
export async function getVideoStatus(
  deps: VideoStatusDeps,
  input: VideoStatusInput,
): Promise<VideoStatus> {
  return mapVideoStatus(input.videoId, await fetchVideoStatus(deps, input));
}

/**
 * The server's current byte offset (CC-MEDIA-2). Neither a failed request nor
 * a terminal video error supplies a usable offset.
 */
export async function readUploadOffset(
  deps: VideoStatusDeps,
  input: VideoStatusInput,
): Promise<number | undefined> {
  const probe = await probeUpload(deps, input);
  return typeof probe === 'number' ? probe : undefined;
}

/** A failed probe leaves the offset unknown. A failed video stops recovery. */
export async function probeUpload(
  deps: VideoStatusDeps,
  input: VideoStatusInput,
): Promise<number | 'expired' | 'failed' | undefined> {
  try {
    const raw = await fetchVideoStatus(deps, input);
    const status = statusRecord(input.videoId, raw);
    if (status === undefined) return undefined;
    const { expired, failed, uploading } = inspectStatus(status);
    if (failed) return expired ? 'expired' : 'failed';
    return readBytesTransferred(uploading);
  } catch (err) {
    deps.logger?.debug('upload offset probe failed — keeping the current offset', {
      videoId: input.videoId,
      error: errorMessageOf(err),
    });
    return undefined;
  }
}
