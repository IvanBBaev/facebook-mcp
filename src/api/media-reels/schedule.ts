// Schedule validation (CC-SCHED-2/3) (X10 split of `media-reels.ts`).

import {
  REEL_SCHEDULE_MAX_LEAD_MS,
  REEL_SCHEDULE_MIN_LEAD_MS,
  REEL_TIMEZONE_CAVEAT,
} from './constants.js';
import type { ReelVideoState } from './constants.js';
import { localReelError } from './errors.js';

// ---------------------------------------------------------------------------
// 5. Scheduling (CC-SCHED-2/3)
// ---------------------------------------------------------------------------

/** What the caller asked for, echoed back with the caveats attached. */
export interface ReelScheduleEcho {
  /** Exactly what goes on the wire as `scheduled_publish_time` (Unix SECONDS). */
  readonly epochSeconds: number;
  /** The same instant in UTC ISO-8601, for the operator to sanity-check. */
  readonly utc: string;
  /** Milliseconds from "now" to the requested instant. */
  readonly leadMs: number;
  readonly windowNote: string;
  /** The Page's IANA timezone when the caller knew it; display-only. */
  readonly pageTimezone?: string;
  readonly timezoneCaveat: string;
}

const REEL_SCHEDULE_WINDOW_NOTE = `Accepted Reels scheduling window: strictly more than ${String(REEL_SCHEDULE_MIN_LEAD_MS / 60_000)} minutes ahead and at most ${String(REEL_SCHEDULE_MAX_LEAD_MS / (24 * 60 * 60 * 1000))} days out.`;

/**
 * Upper bound on a value that can still plausibly be Unix SECONDS (year 5138).
 *
 * Unit confusion is the classic scheduling bug, and a millisecond timestamp is a
 * perfectly valid safe integer, so the range check is what catches it: any epoch
 * expressed in milliseconds for a date after 1973 is far above this bound. The
 * value is rejected rather than divided by 1000, because guessing the caller's
 * unit is how a Reel gets published at the wrong time.
 */
const REEL_MAX_PLAUSIBLE_EPOCH_SECONDS = 100_000_000_000;

function toUtcIso(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString();
}

/**
 * Validate the requested publish time against the Reels window and build the
 * echo. Returns `undefined` for the non-scheduled states.
 *
 * Throws when the state and the time disagree, so a "SCHEDULED with no time" or
 * a past timestamp is rejected here — before any bytes move — rather than being
 * quietly forwarded to Graph.
 */
export function validateReelSchedule(
  videoState: ReelVideoState,
  scheduledPublishTime: number | undefined,
  nowMs: number,
  pageTimezone?: string,
): ReelScheduleEcho | undefined {
  if (videoState !== 'SCHEDULED') {
    if (scheduledPublishTime !== undefined) {
      throw localReelError(
        'finish',
        'schedule',
        'validation',
        `scheduled_publish_time is only meaningful with video_state=SCHEDULED (got ${videoState}). Either drop the time or switch the state — silently ignoring it would publish immediately.`,
      );
    }
    return undefined;
  }

  if (scheduledPublishTime === undefined) {
    throw localReelError(
      'finish',
      'schedule',
      'validation',
      `video_state=SCHEDULED requires scheduled_publish_time (Unix seconds). ${REEL_SCHEDULE_WINDOW_NOTE}`,
    );
  }
  if (
    !Number.isSafeInteger(scheduledPublishTime) ||
    scheduledPublishTime <= 0 ||
    scheduledPublishTime > REEL_MAX_PLAUSIBLE_EPOCH_SECONDS
  ) {
    throw localReelError(
      'finish',
      'schedule',
      'validation',
      `scheduled_publish_time must be a positive integer count of Unix SECONDS below ${String(REEL_MAX_PLAUSIBLE_EPOCH_SECONDS)} (got ${String(scheduledPublishTime)}). Passing milliseconds is the likely mistake — read as seconds it lands tens of thousands of years out, so it is rejected rather than divided by 1000 behind your back.`,
    );
  }

  const leadMs = scheduledPublishTime * 1000 - nowMs;
  const requested = toUtcIso(scheduledPublishTime);
  const now = new Date(nowMs).toISOString();

  if (leadMs <= 0) {
    throw localReelError(
      'finish',
      'schedule',
      'validation',
      `scheduled_publish_time ${requested} is in the past (now ${now}). ${REEL_SCHEDULE_WINDOW_NOTE} ${REEL_TIMEZONE_CAVEAT}`,
    );
  }
  if (leadMs <= REEL_SCHEDULE_MIN_LEAD_MS) {
    throw localReelError(
      'finish',
      'schedule',
      'validation',
      `scheduled_publish_time ${requested} is only ${String(Math.round(leadMs / 60_000))} minutes ahead (now ${now}). ${REEL_SCHEDULE_WINDOW_NOTE} ${REEL_TIMEZONE_CAVEAT}`,
    );
  }
  if (leadMs > REEL_SCHEDULE_MAX_LEAD_MS) {
    throw localReelError(
      'finish',
      'schedule',
      'validation',
      `scheduled_publish_time ${requested} is ${String(Math.round(leadMs / (24 * 60 * 60 * 1000)))} days ahead (now ${now}), beyond the Reels window. ${REEL_SCHEDULE_WINDOW_NOTE}`,
    );
  }

  return {
    epochSeconds: scheduledPublishTime,
    utc: requested,
    leadMs,
    windowNote: REEL_SCHEDULE_WINDOW_NOTE,
    ...(pageTimezone !== undefined ? { pageTimezone } : {}),
    timezoneCaveat:
      pageTimezone === undefined
        ? `${REEL_TIMEZONE_CAVEAT} The Page timezone was not supplied, so no local-time rendering is offered.`
        : `${REEL_TIMEZONE_CAVEAT} The Page reports timezone "${pageTimezone}"; Meta's UI will show this instant in that zone.`,
  };
}
