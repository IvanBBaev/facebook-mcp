// Publish plan (dry run) (X10 split of `media-reels.ts`).

import { REEL_EDGE } from './constants.js';
import type { ReelVideoState } from './constants.js';
import { REEL_QUOTA_NOTE } from './finish.js';
import { assertReelPayload } from './inputs.js';
import { reelLifecycleNotes } from './lifecycle.js';
import type { ReelLifecycleNote } from './lifecycle.js';
import { validateReelSchedule } from './schedule.js';
import type { ReelScheduleEcho } from './schedule.js';

// ---------------------------------------------------------------------------
// 10. Dry-run plan + the full three-phase orchestration
// ---------------------------------------------------------------------------

/** Everything a preview needs, without holding the bytes. */
export interface ReelPlanInput {
  readonly pageId: string;
  readonly byteLength: number;
  readonly videoState: ReelVideoState;
  readonly description?: string;
  readonly scheduledPublishTime?: number;
  readonly pageTimezone?: string;
}

export interface ReelPlan {
  readonly summary: string;
  readonly warnings: readonly string[];
  readonly schedule?: ReelScheduleEcho;
  readonly lifecycle: readonly ReelLifecycleNote[];
  readonly readEdge: string;
  readonly quotaNote: string;
}

/**
 * Everything the write can be checked for without touching the network — so the
 * tool layer's dry run rejects a bad schedule before an operator confirms it,
 * and validation cannot diverge between preview and apply (both call
 * {@link validateReelSchedule}).
 */
export function planReelPublish(input: ReelPlanInput, nowMs: number): ReelPlan {
  assertReelPayload(input.byteLength);
  const schedule = validateReelSchedule(
    input.videoState,
    input.scheduledPublishTime,
    nowMs,
    input.pageTimezone,
  );

  const warnings: string[] = [
    // C10 / CC-MEDIA-9: state the absence of a local probe rather than implying one.
    'The video file is not decoded locally, so aspect ratio (9:16), resolution (>= 540x960), duration (3-90 s) and codec are checked only by Meta — a violation surfaces as a finish-phase rejection after the bytes have already been uploaded.',
    REEL_QUOTA_NOTE,
  ];
  if (input.videoState === 'PUBLISHED') {
    warnings.push(
      'video_state=PUBLISHED publishes as soon as encoding completes; there is no unpublish step in this flow.',
    );
  }
  if (input.description === undefined) {
    warnings.push(
      'No description supplied — the Reel will be published without a caption.',
    );
  }

  const scheduleSuffix =
    schedule === undefined ? '' : ` scheduled for ${schedule.utc} (UTC)`;

  return {
    summary: `Publish a ${String(input.byteLength)}-byte Reel to Page ${input.pageId} with video_state=${input.videoState}${scheduleSuffix}.`,
    warnings,
    ...(schedule !== undefined ? { schedule } : {}),
    lifecycle: reelLifecycleNotes(input.videoState),
    readEdge: `/${input.pageId}/${REEL_EDGE}`,
    quotaNote: REEL_QUOTA_NOTE,
  };
}
