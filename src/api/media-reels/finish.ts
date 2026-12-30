// Phase 3 — finish (X10 split of `media-reels.ts`).

import { matchesUploadVideo } from '../../core/index.js';
import type { FbResponse } from '../../core/index.js';
import { REEL_EDGE, REEL_PROCESSING_NOTE, REEL_QUOTA_PER_24H } from './constants.js';
import type { ReelVideoState } from './constants.js';
import type { ReelsDeps } from './deps.js';
import {
  REEL_AMBIGUOUS_BASE_TEXT,
  finishRequestError,
  localReelError,
  reelVerifyToolFor,
  requireActiveUpload,
  withReelVideoId,
} from './errors.js';
import { reelLifecycleNotes } from './lifecycle.js';
import type { ReelLifecycleNote } from './lifecycle.js';
import { asRecord, namesAnId, stringField } from './parse.js';
import { reportReelProgress } from './progress.js';
import { validateReelSchedule } from './schedule.js';
import type { ReelScheduleEcho } from './schedule.js';

// ---------------------------------------------------------------------------
// 9. Phase 3 — finish
// ---------------------------------------------------------------------------

export interface FinishReelInput {
  readonly pageId: string;
  readonly videoId: string;
  readonly videoState: ReelVideoState;
  readonly description?: string;
  readonly title?: string;
  /** Unix SECONDS; required for `SCHEDULED`, rejected for the other states. */
  readonly scheduledPublishTime?: number;
  /** The Page's IANA timezone, for the echoed caveat. Display-only. */
  readonly pageTimezone?: string;
  readonly token?: string;
}

export interface ReelFinishResult {
  readonly videoId: string;
  /**
   * The state that was REQUESTED (`video_state` on the finish call), echoed
   * from the input — Graph's finish response carries no state to read back
   * (it acknowledges with `success`, at most an id). The live state is only
   * observable afterwards via `GET /{video-id}?fields=status`.
   */
  readonly videoState: ReelVideoState;
  /**
   * Graph confirmed acceptance. Always `true` on a returned result — a finish
   * response that confirms nothing raises an `ambiguous` failure instead of
   * returning `success: false`. `true` means ACCEPTED, not live (CC-MEDIA-7).
   */
  readonly success: boolean;
  /** Present only when Graph returns one; a Reel is addressed by `videoId`. */
  readonly postId?: string;
  readonly schedule?: ReelScheduleEcho;
  readonly lifecycle: readonly ReelLifecycleNote[];
  /** Where to read this Reel back — NOT /feed (see the lifecycle notes). */
  readonly readEdge: string;
  readonly processingNote: string;
  /** The rolling-cap fact, surfaced on success so the budget stays visible. */
  readonly quotaNote: string;
}

/** The rolling-cap fact, stated on every finish result (CC-MEDIA-8). */
export const REEL_QUOTA_NOTE = `This publish consumes one of the Page's ${String(REEL_QUOTA_PER_24H)} API-published Reels per rolling 24 h. Exhausting the window surfaces as a mapped quota error, not a generic failure.`;

/** Phase 3: commit the upload with a `video_state`. This is the visible mutation. */
export async function finishReelUpload(
  deps: ReelsDeps,
  input: FinishReelInput,
): Promise<ReelFinishResult> {
  // Validate BEFORE the call: a bad schedule must not reach Graph at all.
  const schedule = validateReelSchedule(
    input.videoState,
    input.scheduledPublishTime,
    deps.clock.now(),
    input.pageTimezone,
  );

  reportReelProgress(deps, { progress: 1, total: 1, message: 'reels: finish phase' });
  const verifyTool = reelVerifyToolFor(input.videoState);

  let res: FbResponse<unknown>;
  try {
    requireActiveUpload(deps.signal, 'finish');
    res = await deps.fbRequest<unknown>({
      protocol: 'json',
      method: 'POST',
      host: 'graph',
      path: `/${input.pageId}/${REEL_EDGE}`,
      // Never sent to Graph: core names it on an ambiguous outcome.
      verifyTool,
      params: {
        upload_phase: 'finish',
        video_id: input.videoId,
        video_state: input.videoState,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(schedule !== undefined
          ? { scheduled_publish_time: schedule.epochSeconds }
          : {}),
      },
      pageId: input.pageId,
      ...(input.token !== undefined ? { token: input.token } : {}),
      ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    });
  } catch (err) {
    throw withReelVideoId(
      finishRequestError(err, deps.signal),
      input.videoId,
      verifyTool,
    );
  }

  const rec = asRecord(res.data);
  const postId = stringField(rec, 'post_id') ?? stringField(rec, 'id');
  // Only an explicit `true` confirms; an id confirms only when Graph said
  // nothing about success at all. An explicit `false` (or any non-`true`
  // value) next to an id is Graph's verdict, and the id is a reference to
  // the video, not a contradiction of that verdict.
  const rawSuccess = rec?.['success'];
  // An optional post id can differ from the upload id. An explicit video_id
  // must identify the reserved upload, even beside an affirmative receipt.
  const sameUpload = matchesUploadVideo(rec, input.videoId);
  const success =
    sameUpload && (rawSuccess === true || (rawSuccess === undefined && namesAnId(rec)));
  if (!success) {
    // A 2xx whose payload confirms nothing (`{"success": false}`, or a shape we
    // do not recognise). Returning this as a result with `success: false` is how
    // a failed publish gets rendered as a completed one, so it is raised instead
    // — as `ambiguous`, because the bytes did reach Graph and the write may still
    // have landed. Never re-published automatically: verify first (C2).
    throw withReelVideoId(
      localReelError('finish', 'ambiguous', 'ambiguous', REEL_AMBIGUOUS_BASE_TEXT),
      input.videoId,
      verifyTool,
    );
  }

  deps.logger.info('reels.finish', {
    pageId: input.pageId,
    videoId: input.videoId,
    videoState: input.videoState,
    success,
  });

  return {
    videoId: input.videoId,
    videoState: input.videoState,
    success,
    ...(postId !== undefined ? { postId } : {}),
    ...(schedule !== undefined ? { schedule } : {}),
    lifecycle: reelLifecycleNotes(input.videoState),
    readEdge: `/${input.pageId}/${REEL_EDGE}`,
    processingNote: REEL_PROCESSING_NOTE,
    quotaNote: REEL_QUOTA_NOTE,
  };
}
