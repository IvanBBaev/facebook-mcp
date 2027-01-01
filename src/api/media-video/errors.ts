// Upload errors and fault classification (X10 split of `media-video.ts`).

import { GraphApiError } from '../../core/index.js';
import type { ErrorAction } from '../../core/index.js';
import {
  SESSION_DESYNC_NOTE,
  SESSION_FINISHED_NOTE,
  SESSION_FINISH_UNCONFIRMED_NOTE,
  SESSION_LOST_NOTE,
} from './constants.js';
import type { VideoUploadSession } from './model.js';

// ---------------------------------------------------------------------------
// Internal: error construction (F06's `makeAction` is private — mirror the shape)
// ---------------------------------------------------------------------------

function uploadError(
  message: string,
  action: ErrorAction,
  httpStatus = 0,
  cause?: unknown,
): GraphApiError {
  return new GraphApiError(message, {
    code: 0,
    httpStatus,
    action,
    ...(cause !== undefined ? { cause } : {}),
  });
}

/** The in-process session is unknown or expired: nothing to resume (CC-MEDIA-1). */
export function sessionLostError(uploadSessionId: string): GraphApiError {
  return uploadError(
    `unknown upload session '${uploadSessionId}' — ${SESSION_LOST_NOTE}`,
    {
      category: 'not_found',
      retryable: false,
      operatorText: SESSION_LOST_NOTE,
    },
  );
}

/** Client and server disagree; re-creating silently could duplicate the video (CC-MEDIA-3). */
export function desyncError(detail: string, cause?: unknown): GraphApiError {
  return uploadError(
    `cannot continue upload (${detail}) — ${SESSION_DESYNC_NOTE}`,
    {
      category: 'validation',
      retryable: false,
      operatorText: SESSION_DESYNC_NOTE,
    },
    0,
    cause,
  );
}

/** The session already produced a video; a second `finish` could produce a second post (CC-MEDIA-3). */
function alreadyFinishedError(session: VideoUploadSession): GraphApiError {
  const video = session.videoId !== undefined ? ` as video '${session.videoId}'` : '';
  return uploadError(
    `upload session '${session.uploadSessionId}' is already finished${video} — ${SESSION_FINISHED_NOTE}`,
    {
      category: 'validation',
      retryable: false,
      operatorText: SESSION_FINISHED_NOTE,
    },
  );
}

/**
 * The session's `finish` may already have created (and published) the video; a
 * second `finish` or a fresh transfer could duplicate it. Terminal: the caller
 * must poll the video status, not retry.
 */
function finishUnconfirmedError(session: VideoUploadSession): GraphApiError {
  const video = session.videoId !== undefined ? ` (video '${session.videoId}')` : '';
  return uploadError(
    `upload session '${session.uploadSessionId}'${video} has a finish of unknown outcome — ${SESSION_FINISH_UNCONFIRMED_NOTE}`,
    {
      category: 'validation',
      retryable: false,
      operatorText: SESSION_FINISH_UNCONFIRMED_NOTE,
      ...statusNextTool(session.videoId),
    },
  );
}

/** Refuse a terminal session, including a video the server has discarded. */
export function assertNotTerminal(session: VideoUploadSession): void {
  if (session.phase === 'finished') throw alreadyFinishedError(session);
  if (session.phase === 'finish_unconfirmed') throw finishUnconfirmedError(session);
  if (session.phase === 'discarded') {
    throw desyncError(
      `upload session '${session.uploadSessionId}' has a discarded video`,
    );
  }
}

/** A caller-side argument problem — never retryable, never a wire call. */
export function invalidInputError(detail: string): GraphApiError {
  return uploadError(`invalid video upload input (${detail})`, {
    category: 'validation',
    retryable: false,
    operatorText: `fix the request and try again: ${detail}`,
  });
}

/** ` for video '<id>'` when the start phase assigned one, else empty. */
function videoRef(videoId: string | undefined): string {
  return videoId !== undefined ? ` for video '${videoId}'` : '';
}

/** Verify-tool for a video whose upload may have progressed (CC-MEDIA-7). */
const VIDEO_STATUS_TOOL = 'facebook_get_video_status';

/**
 * The status-check step of a failed upload's guidance. The status read takes the
 * video id, so it is named — in the text and as `nextTool` — only when the start
 * phase assigned one; without an id the caller cannot run it, and the guidance
 * sends them where the video would show instead.
 */
export function statusCheckStep(videoId: string | undefined): string {
  return videoId !== undefined
    ? `check the video status with ${VIDEO_STATUS_TOOL}${videoRef(videoId)}`
    : "the start phase returned no video id to poll, so check the Page's video library in Meta Business Suite";
}

/** `{ nextTool }` for a failed upload's action — only when the caller holds the id it needs. */
export function statusNextTool(videoId: string | undefined): { nextTool?: string } {
  return videoId !== undefined ? { nextTool: VIDEO_STATUS_TOOL } : {};
}

/** `{ verifyTool }` for a write that runs once the start phase assigned a video id (C2). */
export function statusVerifyTool(videoId: string | undefined): { verifyTool?: string } {
  return videoId !== undefined ? { verifyTool: VIDEO_STATUS_TOOL } : {};
}

/**
 * The resume budget is spent. Not retryable HERE — the caller must check status
 * first. The video id rides on the error: the operator text sends the caller to
 * the video status, and a per-call registry (the tools layer builds one per
 * upload) is gone by the time the caller reads this, so the error is the only
 * place left that still knows which video to poll.
 */
export function resumeExhaustedError(
  detail: string,
  resumes: number,
  videoId: string | undefined,
  cause?: unknown,
): GraphApiError {
  const ref = videoRef(videoId);
  return uploadError(
    `video upload could not be resumed after ${resumes} attempt(s) (${detail})${ref}`,
    {
      category: 'transient',
      retryable: false,
      operatorText: `the upload kept failing — ${statusCheckStep(videoId)} before re-uploading, then restart the upload`,
      ...statusNextTool(videoId),
    },
    0,
    cause,
  );
}

/**
 * True when a failed `finish` may nonetheless have created the video: an
 * ambiguous outcome, a 5xx, or no HTTP status at all. With no HTTP status, only
 * an ambiguous (or unclassified) fault may have landed. Core classifies a
 * connect-phase fault as `transient` precisely because the request provably
 * never reached Facebook, and an auth or validation refusal at status 0 was
 * raised before the wire — telling the caller "the finish may have gone
 * through" would contradict both. A non-Graph error (an abort, a bug in a
 * seam) says nothing about the wire, so it is treated as may-have-landed.
 */
export function finishMayHaveLanded(err: unknown): boolean {
  if (!(err instanceof GraphApiError)) return true;
  const action = err.action;
  const unsentAtStatusZero =
    err.httpStatus === 0 &&
    action !== undefined &&
    action.category !== 'ambiguous' &&
    action.category !== 'unknown';
  return (
    action?.category === 'ambiguous' ||
    err.httpStatus >= 500 ||
    (err.httpStatus === 0 && !unsentAtStatusZero)
  );
}

/**
 * A `finish` fault that may have landed (ambiguous, 5xx, or no HTTP status at
 * all) re-raised with the video id in its guidance. The generic ambiguous-write
 * action points at the feed, which cannot say whether THIS video was finished;
 * the video status can, but only with the id `start` assigned — which nothing
 * else hands back once the call fails. The Graph line (`message`), code, status
 * and category are kept verbatim; the original fault is the `cause`. A clean
 * rejection (4xx) did not create anything and propagates untouched.
 */
export function withFinishVideoId(err: unknown, videoId: string | undefined): unknown {
  if (videoId === undefined || !(err instanceof GraphApiError)) return err;
  if (!finishMayHaveLanded(err)) return err;
  const action = err.action;
  const guidance =
    `the finish for video '${videoId}' may have gone through — poll ${VIDEO_STATUS_TOOL} ` +
    `with that id before finishing or uploading again`;
  return new GraphApiError(err.message, {
    code: err.code,
    httpStatus: err.httpStatus,
    ...(err.subcode !== undefined ? { subcode: err.subcode } : {}),
    ...(err.type !== undefined ? { type: err.type } : {}),
    ...(err.fbtraceId !== undefined ? { fbtraceId: err.fbtraceId } : {}),
    ...(err.userTitle !== undefined ? { userTitle: err.userTitle } : {}),
    ...(err.userMessage !== undefined ? { userMessage: err.userMessage } : {}),
    action: {
      category: action?.category ?? 'ambiguous',
      retryable: action?.retryable ?? false,
      operatorText:
        action !== undefined ? `${action.operatorText} — ${guidance}` : guidance,
      nextTool: VIDEO_STATUS_TOOL,
      ...(action?.retryAfterMs !== undefined
        ? { retryAfterMs: action.retryAfterMs }
        : {}),
    },
    cause: err,
  });
}

/**
 * True when a failed chunk write may be retried by re-reading the server offset.
 * Prefers F06's authoritative `ErrorAction.category`: `transient` is an explicit
 * blip, and `ambiguous` is safe here — unlike a one-shot write, a chunk is
 * offset-idempotent, so re-sending the tail after re-reading the offset cannot
 * duplicate anything (CC-MEDIA-2). Falls back to the HTTP status for errors
 * raised before the matrix ran. Everything else (auth, permission, validation,
 * not_found) propagates untouched.
 */
export function isResumableUploadError(err: unknown): boolean {
  if (!(err instanceof GraphApiError)) return false;
  const category = err.action?.category;
  if (category === 'transient' || category === 'ambiguous') return true;
  if (category !== undefined) return false;
  return err.httpStatus >= 500;
}

/** Abort must win over every retry decision: cancellation is not a fault (CC-MCP-2). */
export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}
