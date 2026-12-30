// Phase 1 — start (X10 split of `media-reels.ts`).

import type { FbResponse } from '../../core/index.js';
import { REEL_EDGE } from './constants.js';
import type { ReelsDeps } from './deps.js';
import { localReelError, requireActiveUpload, wrapReelError } from './errors.js';
import { ruploadPathForReel } from './inputs.js';
import { asRecord, stringField } from './parse.js';
import { reportReelProgress } from './progress.js';

// ---------------------------------------------------------------------------
// 7. Phase 1 — start
// ---------------------------------------------------------------------------

export interface StartReelInput {
  readonly pageId: string;
  /**
   * The upload edge. Defaults to {@link REEL_EDGE}; Page video stories run the
   * same start/transfer protocol on `video_stories`.
   */
  readonly edge?: string;
  /** The flow named in a phase error; defaults to `Reels`. */
  readonly label?: string;
  /** Explicit Page token; omitted ⇒ the client resolves one from `pageId`. */
  readonly token?: string;
}

/**
 * The handle phase 1 hands to phases 2 and 3. Deliberately NOT persisted: upload
 * state lives for one server lifetime (CC-MEDIA-1/3), and a stale session must
 * fail loudly rather than be silently re-created.
 */
export interface ReelUploadSession {
  readonly videoId: string;
  /** Relative rupload path for the binary POSTs. */
  readonly uploadPath: string;
  /** Hostname only — the full upload URL is never surfaced. */
  readonly uploadHost: string;
  readonly startedAtMs: number;
}

/** Phase 1: reserve a `video_id` and an upload target. Mutates nothing visible. */
export async function startReelUpload(
  deps: ReelsDeps,
  input: StartReelInput,
): Promise<ReelUploadSession> {
  reportReelProgress(deps, { progress: 0, message: 'reels: start phase' });
  requireActiveUpload(deps.signal, 'start');

  let res: FbResponse<unknown>;
  try {
    res = await deps.fbRequest<unknown>({
      protocol: 'json',
      method: 'POST',
      host: 'graph',
      path: `/${input.pageId}/${input.edge ?? REEL_EDGE}`,
      params: { upload_phase: 'start' },
      pageId: input.pageId,
      ...(input.token !== undefined ? { token: input.token } : {}),
      ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    });
  } catch (err) {
    throw wrapReelError(err, 'start', input.label);
  }

  const rec = asRecord(res.data);
  // A reserved id by itself is sufficient, but it does not override an
  // explicit refusal. Do not send bytes or start a replacement session.
  const label = input.label ?? 'Reels';
  if (rec !== undefined && Object.hasOwn(rec, 'success') && rec['success'] !== true) {
    throw localReelError(
      'start',
      'passthrough',
      'unknown',
      `The ${label} start phase did not confirm the upload session. No bytes were sent and nothing was published.`,
    );
  }
  const videoId = stringField(rec, 'video_id');
  if (videoId === undefined) {
    throw localReelError(
      'start',
      'passthrough',
      'unknown',
      `The ${label} start phase returned no video_id, so there is no session to upload into. No bytes were sent and nothing was published.`,
    );
  }

  const uploadPath = ruploadPathForReel(
    stringField(rec, 'upload_url'),
    videoId,
    deps.settings.apiVersion,
    deps.settings.hosts.rupload,
  );

  deps.logger.debug('reels.start', {
    pageId: input.pageId,
    videoId,
    uploadPath,
  });

  return {
    videoId,
    uploadPath,
    uploadHost: deps.settings.hosts.rupload,
    startedAtMs: deps.clock.now(),
  };
}
