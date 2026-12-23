// Advisory progress reporting (CC-MCP-1) (X10 split of `media-reels.ts`).

import { errorMessageOf } from '../../core/index.js';
import type { ProgressUpdate } from '../../core/index.js';
import type { ReelsDeps } from './deps.js';

/**
 * Feed the progress sink, defensively. A sink is ADVISORY: the tools layer
 * bridges it onto an MCP `progressToken` notification (CC-MCP-1), and that
 * notification can fail on a closing transport. A throwing sink must never fail
 * an upload whose bytes are already on Meta's side — on this edge the damage is
 * worse than a lost notification, because a reserved `video_id` lives for one
 * server lifetime (CC-MEDIA-1) and only `finishReelUpload` names it, so a throw
 * in front of the commit strands the whole transfer where nothing can find it.
 * The throw is contained, and logged rather than silently dropped.
 *
 * `media-video.ts` states and keeps the same contract for the legacy resumable
 * edge; the two upload paths must not disagree about whether reporting is fatal.
 */
export function reportReelProgress(deps: ReelsDeps, update: ProgressUpdate): void {
  if (deps.onProgress === undefined) return;
  try {
    deps.onProgress(update);
  } catch (err) {
    deps.logger.warn('reels.progress.failed', {
      progress: update.progress,
      ...(update.total !== undefined ? { total: update.total } : {}),
      error: errorMessageOf(err),
    });
  }
}
