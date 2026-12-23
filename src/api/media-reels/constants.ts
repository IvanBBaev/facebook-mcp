// The Reels contract constants (X10 split of `media-reels.ts`).

// ---------------------------------------------------------------------------
// 1. Constants — the Reels contract in one scannable block
// ---------------------------------------------------------------------------

/** The Page edge that owns the whole Reels lifecycle (publish AND read). */
export const REEL_EDGE = 'video_reels';

/** First path segment of the rupload target, per Meta's `upload_url`. */
export const REEL_UPLOAD_PATH_PREFIX = 'video-upload';

/**
 * `video_state` values the finish phase accepts. Frozen tuple so the tool layer
 * can build its enum from the same source instead of re-typing the strings.
 */
export const REEL_VIDEO_STATES = ['PUBLISHED', 'DRAFT', 'SCHEDULED'] as const;

/** Publish disposition passed to the finish phase. */
export type ReelVideoState = (typeof REEL_VIDEO_STATES)[number];

/** The three phases, in order. Every failure is attributed to exactly one. */
export const REEL_PHASES = ['start', 'transfer', 'finish'] as const;

/** Which phase a failure happened in (CC-MEDIA-9 — always surfaced). */
export type ReelPhase = (typeof REEL_PHASES)[number];

/** Default rupload chunk size. Overridable per call via {@link ReelsDeps}. */
export const REEL_CHUNK_BYTES = 4 * 1024 * 1024;

/** How many times the transfer loop may resume before giving up. */
export const REEL_MAX_RESUME_ATTEMPTS = 5;

/**
 * Base wait before a transfer re-drive (a resumed chunk after a transient fault,
 * or a re-send after a POST that left the offset where it was); scaled linearly
 * by the attempt number. Without it the whole resume budget burns in
 * milliseconds against the very outage it is meant to ride out.
 */
export const REEL_RESUME_BACKOFF_MS = 250;

/**
 * Longest server-named wait (`retryAfterMs`, from a `Retry-After`) the transfer
 * loop sleeps through before a re-drive. A longer one surfaces at once with the
 * wait attached, so the caller schedules the retry instead of this call holding
 * the upload open — or, worse, re-driving straight into the announced window.
 */
export const REEL_MAX_RESUME_WAIT_MS = 30_000;

/**
 * Reels scheduling window: strictly MORE than 10 minutes ahead and no more than
 * 29 days out. Tighter than the feed's 10 min – 75 days window — a Reels-specific
 * rule, which is exactly why this module does not reuse the feed scheduler.
 */
export const REEL_SCHEDULE_MIN_LEAD_MS = 10 * 60 * 1000;

/** Upper bound of the Reels scheduling window (29 days). */
export const REEL_SCHEDULE_MAX_LEAD_MS = 29 * 24 * 60 * 60 * 1000;

/** Documented cap: 30 API-published Reels per Page per rolling 24 h (CC-MEDIA-8). */
export const REEL_QUOTA_PER_24H = 30;

/**
 * Fallback reset hint when Graph supplies no `estimated_time_to_regain_access`.
 * The window is ROLLING, so a slot frees when the oldest of the last
 * {@link REEL_QUOTA_PER_24H} publishes ages out — i.e. at most 24 h, usually less.
 */
export const REEL_QUOTA_DEFAULT_RESET_MS = 24 * 60 * 60 * 1000;

/** The Page-timezone caveat echoed with every SCHEDULED result (CC-SCHED-2/3). */
export const REEL_TIMEZONE_CAVEAT =
  'Graph stores scheduled_publish_time as a UTC Unix timestamp; the Page timezone only changes how Meta DISPLAYS it. Confirm the echoed UTC instant is the one you meant — this server performs no local-time arithmetic.';

/**
 * Why `success: true` from the finish phase is not "it is live" (CC-MEDIA-7).
 */
export const REEL_PROCESSING_NOTE =
  'Graph ACCEPTED the finish call; encoding and publishing continue asynchronously. success:true is acceptance, not visibility — poll GET /{video-id}?fields=status before reporting the Reel as live.';
