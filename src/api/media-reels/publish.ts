// One-call publish: start, transfer, finish (X10 split of `media-reels.ts`).

import type { ReelVideoState } from './constants.js';
import type { ReelsDeps } from './deps.js';
import { ReelPublishError, localReelError } from './errors.js';
import { finishReelUpload } from './finish.js';
import type { ReelFinishResult } from './finish.js';
import { assertReelPayload } from './inputs.js';
import { validateReelSchedule } from './schedule.js';
import { startReelUpload } from './start.js';
import type { ReelUploadSession } from './start.js';
import { uploadReelBinary } from './transfer.js';
import type { ReelTransferResult } from './transfer.js';

export interface PublishReelInput {
  readonly pageId: string;
  readonly data: Uint8Array;
  readonly videoState: ReelVideoState;
  readonly description?: string;
  readonly title?: string;
  readonly scheduledPublishTime?: number;
  readonly pageTimezone?: string;
  readonly contentType?: string;
  readonly token?: string;
}

export interface PublishReelResult {
  readonly session: ReelUploadSession;
  readonly transfer: ReelTransferResult;
  readonly finish: ReelFinishResult;
  readonly elapsedMs: number;
}

/**
 * Re-raise a finish-phase schedule rejection that the upload itself caused.
 *
 * `finishReelUpload` re-validates the schedule against a FRESH clock, which is
 * right — the lead that matters is the one at the commit, not the one at
 * submission. But by that point a `video_id` is reserved and every byte is on
 * Meta's side, so the plain message ("only N minutes ahead") reads as if the
 * operator submitted a bad time when in fact they submitted a good one and the
 * upload outran it. Reported as-is it sends them to fix the wrong thing and says
 * nothing about the session they now own (CC-MEDIA-9).
 */
function scheduleOutrunError(
  original: ReelPublishError,
  session: ReelUploadSession,
  transfer: ReelTransferResult,
  elapsedMs: number,
): ReelPublishError {
  return localReelError(
    'finish',
    'schedule',
    'validation',
    `The upload outran the requested schedule: scheduled_publish_time was inside the Reels window when this publish started, and was not ${String(Math.round(elapsedMs / 1000))} s later when the ${String(transfer.byteLength)}-byte upload finished. ${original.reel.operatorText} Nothing was published and the finish call was never made, but video_id ${session.videoId} is reserved with all bytes already uploaded. Re-running the publish reserves a NEW video_id and re-uploads — choose a scheduled_publish_time with enough lead to cover the upload itself. ✎ UNVERIFIED (G-TOOL-3, Phase 2): whether a reserved-but-never-finished session expires on its own or leaves a visible artefact — read GET /${session.videoId}?fields=status before assuming it is gone.`,
  );
}

/**
 * Drive all three phases.
 *
 * The schedule is validated FIRST, before the start call, so an invalid publish
 * time costs no Graph write and no uploaded bytes. That check is not the last
 * word: the lead Graph enforces is the one at the FINISH call, so a slow upload
 * can carry a legal time out of the window — and THAT rejection is not free, so
 * it is re-raised naming the cause and the session left behind. Failures keep
 * their phase name (CC-MEDIA-9) so the operator learns whether the parameters,
 * the bytes or the media spec was the problem.
 */
export async function publishReel(
  deps: ReelsDeps,
  input: PublishReelInput,
): Promise<PublishReelResult> {
  const startedAtMs = deps.clock.now();

  // Fail before mutating anything. Both checks are cheap and local, and the start
  // phase already reserves a `video_id` server-side — so an unusable payload or a
  // bad publish time must be caught here, not one Graph write later.
  assertReelPayload(input.data.byteLength);
  validateReelSchedule(
    input.videoState,
    input.scheduledPublishTime,
    startedAtMs,
    input.pageTimezone,
  );

  const session = await startReelUpload(deps, {
    pageId: input.pageId,
    ...(input.token !== undefined ? { token: input.token } : {}),
  });

  const transfer = await uploadReelBinary(deps, {
    session,
    freshSession: true,
    data: input.data,
    pageId: input.pageId,
    ...(input.token !== undefined ? { token: input.token } : {}),
    ...(input.contentType !== undefined ? { contentType: input.contentType } : {}),
  });

  let finish: ReelFinishResult;
  try {
    finish = await finishReelUpload(deps, {
      pageId: input.pageId,
      videoId: session.videoId,
      videoState: input.videoState,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.scheduledPublishTime !== undefined
        ? { scheduledPublishTime: input.scheduledPublishTime }
        : {}),
      ...(input.pageTimezone !== undefined ? { pageTimezone: input.pageTimezone } : {}),
      ...(input.token !== undefined ? { token: input.token } : {}),
    });
  } catch (err) {
    if (err instanceof ReelPublishError && err.reel.kind === 'schedule') {
      throw scheduleOutrunError(err, session, transfer, deps.clock.now() - startedAtMs);
    }
    throw err;
  }

  return {
    session,
    transfer,
    finish,
    elapsedMs: deps.clock.now() - startedAtMs,
  };
}
