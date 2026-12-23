// Tunables, model-facing notes, hosts and the rupload path (X10 split of `media-video.ts`).

import type { GraphHost } from '../../core/index.js';

// ---------------------------------------------------------------------------
// Public constants
// ---------------------------------------------------------------------------

/** Default chunk size (4 MiB) — small enough to resume cheaply, large enough to be efficient. */
export const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024;

/** Floor for a caller-supplied chunk size (64 KiB); smaller means pathological round-trip counts. */
export const MIN_CHUNK_SIZE = 64 * 1024;

/** Ceiling for a caller-supplied chunk size (64 MiB); larger means a single failure costs too much. */
export const MAX_CHUNK_SIZE = 64 * 1024 * 1024;

/**
 * Default bound on resume attempts for ONE transfer (not per chunk). Mirrors
 * F08's `DEFAULT_MAX_RESUME_ATTEMPTS` intent: enough to ride out a blip, few
 * enough that a broken session fails fast instead of hammering the edge.
 */
export const DEFAULT_MAX_RESUME_ATTEMPTS = 4;

/** Base wait before a resume attempt; scaled linearly by the attempt number. */
export const DEFAULT_RESUME_BACKOFF_MS = 250;

/**
 * Longest server-named wait (`retryAfterMs`, from a `Retry-After`) a resume
 * sleeps through before re-driving a chunk. Matches the transport's own cap: a
 * longer one surfaces at once with the wait attached, so the caller schedules
 * the retry instead of this call re-driving into the announced window.
 */
export const MAX_RESUME_WAIT_MS = 30_000;

/**
 * How long an untouched upload session is kept before eviction (1 hour).
 * Eviction is keyed on the LAST ACTIVITY timestamp, which starts equal to
 * `createdAt` — so a session nobody touches disappears exactly `ttlMs` after
 * creation (the documented TTL), while a large in-flight upload is not evicted
 * out from under its own state machine. ✎ verify empirically: Graph's real
 * server-side session lifetime is undocumented; when it expires first, the
 * transfer surfaces {@link SESSION_DESYNC_NOTE} from the edge instead (CC-MEDIA-3).
 */
export const DEFAULT_SESSION_TTL_MS = 60 * 60 * 1000;

/** Model-facing note when the in-process session is gone (restart, TTL, wrong id) — CC-MEDIA-1. */
export const SESSION_LOST_NOTE = 'upload session lost — restart the upload';

/** Model-facing note when client and server disagree about the session/offsets — CC-MEDIA-3. */
export const SESSION_DESYNC_NOTE =
  'upload session desynced — restart the upload (do not re-create silently)';

/**
 * Model-facing note when a session that already went through `finish` is used
 * again. `finish` is NOT idempotent — Graph can mint a second post for the same
 * bytes — so the session is kept as a tombstone and refused, rather than dropped
 * (a "session lost" answer would say "restart the upload", i.e. duplicate it).
 */
export const SESSION_FINISHED_NOTE =
  'upload session already finished — poll the video status instead of finishing it again';

/**
 * Model-facing note when a session whose `finish` may have landed (the answer
 * was lost, a 5xx, or a 2xx without a video id) is used again. The session is a
 * tombstone: a second `finish` could publish the same video twice, and a fresh
 * transfer would feed bytes into a session Meta may already have closed.
 */
export const SESSION_FINISH_UNCONFIRMED_NOTE =
  'upload session finish outcome unknown — poll the video status; do not finish or upload it again';

/** Model-facing note attached to every successful create: created is not ready — CC-MEDIA-7. */
export const CREATED_NOT_READY_NOTE =
  'video created but not necessarily ready — poll the video status before treating it as published';

/** `fields` value for the status probe. Kept minimal: the status object only. */
export const VIDEO_STATUS_FIELDS = 'status';

/** Model-facing note per mapped status kind (UX #7: every terminal state says what to do next). */
export const STATUS_NOTES = {
  uploading: 'upload still in progress — bytes are still being transferred',
  processing: 'video is still processing — not playable yet; poll again',
  ready: 'video is ready — check the publishing phase for whether it is live',
  error: 'video upload/processing failed — read the error before re-uploading',
  unknown: 'video status unavailable or unrecognized — poll again',
} as const;

// Hosts are fixed per phase (C7 host allowlist): the legacy video edge creates and
// finalizes the session, the rupload edge takes the bytes, and status reads go to
// the ordinary graph edge like any other node read.
export const VIDEO_EDGE_HOST: GraphHost = 'graph-video';
export const RUPLOAD_HOST: GraphHost = 'rupload';
export const STATUS_HOST: GraphHost = 'graph';

/** First path segment of the rupload target for video, per Meta's upload URL. */
export const VIDEO_UPLOAD_PATH_PREFIX = 'video-upload';

/**
 * Build the rupload path for a transfer chunk.
 *
 * The rupload host does not use the Graph layout: its paths are
 * `/{api-name}/{version}/{id}`, so the version is the SECOND segment. Core
 * validates this path but deliberately never injects a version into it (doing so
 * would emit `/{version}/video-upload/{version}/{id}`), which is why the version
 * has to be composed here.
 */
export function ruploadPathForSession(
  uploadSessionId: string,
  apiVersion: string,
): string {
  return `/${VIDEO_UPLOAD_PATH_PREFIX}/${apiVersion}/${uploadSessionId}`;
}
