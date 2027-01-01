// Phase 2 — transfer, resuming from the server offset (CC-MEDIA-2) (X10 split of `media-reels.ts`).

import {
  hasFileOffset,
  matchesUploadVideo,
  parseRetryAfterMs,
} from '../../core/index.js';
import type { FbResponse } from '../../core/index.js';
import {
  REEL_CHUNK_BYTES,
  REEL_MAX_RESUME_ATTEMPTS,
  REEL_MAX_RESUME_WAIT_MS,
  REEL_RESUME_BACKOFF_MS,
} from './constants.js';
import type { ReelsDeps } from './deps.js';
import {
  REEL_SESSION_TEXT,
  classifyReelFailure,
  localReelError,
  requireActiveUpload,
  transferWaitError,
  wrapReelError,
} from './errors.js';
import { assertReelPayload, intOption } from './inputs.js';
import { chunkRefused, serverOffsetOf } from './parse.js';
import { reportReelProgress } from './progress.js';
import type { ReelUploadSession } from './start.js';

// ---------------------------------------------------------------------------
// 8. Phase 2 — transfer the binary (server-offset driven, CC-MEDIA-2)
// ---------------------------------------------------------------------------

export interface UploadReelBinaryInput {
  readonly session: ReelUploadSession;
  /** A reservation just opened for this transfer cannot contain bytes from an earlier run. */
  readonly freshSession?: boolean;
  readonly data: Uint8Array;
  readonly token?: string;
  readonly pageId?: string;
  /** Overrides the default `application/octet-stream` chunk content type. */
  readonly contentType?: string;
}

export interface ReelTransferResult {
  readonly videoId: string;
  readonly byteLength: number;
  /** Chunk POSTs that succeeded. */
  readonly chunks: number;
  /** How many times the loop resumed after a transient failure. */
  readonly resumes: number;
  /** Offset the loop finished at (equals `byteLength` on a clean run). */
  readonly finalOffset: number;
  /** true ⇒ at least one offset came from the server, not from our arithmetic. */
  readonly serverReportedOffset: boolean;
}

/**
 * Phase 2: push the bytes to the rupload host.
 *
 * Offset discipline, in order of authority:
 *   1. the offset the server reported on the last response,
 *   2. our own `offset + bytes sent` arithmetic (only when the server was silent).
 *
 * On a transient failure the loop rewinds to the last ACKNOWLEDGED offset — the
 * offset left by the most recent successful chunk POST, which is the server's own
 * number whenever the server gave one. Rewinding to the newest server offset
 * instead would be wrong on a mixed stream: if the server reports an offset for
 * chunk 1 and then stays silent through chunk 2, the newest server offset is
 * stale by a whole chunk and the loop would re-send bytes the server has already
 * acknowledged taking. Chunk POSTs are offset-idempotent, so a rewind can never
 * duplicate bytes; when the server has never reported an offset the same chunk is
 * simply re-sent from its own start, which is what core's in-call resume does too.
 *
 * A `session`-class failure (offset desync / expired session) is terminal here by
 * design — resuming an unknown session state is exactly the silent re-create
 * CC-MEDIA-1/3 forbids.
 */
/**
 * Wait before a transfer re-drive: the longer of the linear local backoff and a
 * server-named wait (RFC 9110: a minimum), on the injected clock and honouring
 * the caller's abort. A cancelled wait is wrapped like any transfer fault.
 */
async function reelResumeBackoff(
  deps: ReelsDeps,
  baseMs: number,
  attempt: number,
  serverWaitMs?: number,
): Promise<void> {
  const waitMs = Math.max(baseMs * attempt, serverWaitMs ?? 0);
  if (waitMs === 0) return;
  try {
    await deps.clock.sleep(waitMs, deps.signal);
  } catch (err) {
    throw wrapReelError(err, 'transfer');
  }
}

export async function uploadReelBinary(
  deps: ReelsDeps,
  input: UploadReelBinaryInput,
): Promise<ReelTransferResult> {
  const total = input.data.byteLength;
  assertReelPayload(total);

  const chunkBytes = intOption(deps.chunkBytes, REEL_CHUNK_BYTES, 1, 'chunkBytes');
  const maxResumes = intOption(
    deps.maxResumeAttempts,
    REEL_MAX_RESUME_ATTEMPTS,
    0,
    'maxResumeAttempts',
  );
  // Validated up front, like the other knobs, so a bad value refuses before a byte moves.
  const backoffMs = intOption(
    deps.resumeBackoffMs,
    REEL_RESUME_BACKOFF_MS,
    0,
    'resumeBackoffMs',
  );

  let offset = 0;
  let chunks = 0;
  let resumes = 0;
  let stalled = 0;
  /**
   * Furthest offset the server has ever acknowledged. The stall guard measures
   * progress against THIS, not against the previous chunk: a server that
   * alternates between acknowledging and rewinding advances on every other POST
   * and would otherwise reset the guard forever.
   */
  let highWater = 0;
  // A rewind can leave the host holding more bytes than the current chunk
  // covers. Keep the highest end submitted separate from the highest ACK.
  let submittedEnd = 0;
  /** Offset left by the last successful chunk POST — the rewind point. */
  let acknowledged = 0;
  let lastServerOffset: number | undefined;

  while (offset < total) {
    requireActiveUpload(deps.signal, 'transfer');
    const end = Math.min(offset + chunkBytes, total);
    submittedEnd = Math.max(submittedEnd, end);
    // `subarray` is a view — the source buffer is never copied per chunk.
    const chunk = input.data.subarray(offset, end);

    let res: FbResponse<unknown>;
    try {
      res = await deps.fbRequest<unknown>({
        protocol: 'rupload',
        method: 'POST',
        host: 'rupload',
        path: input.session.uploadPath,
        fileOffset: offset,
        // A successful offset probe can confirm a lost POST. Its response
        // still goes through the same offset and refusal checks below.
        acceptCompletedProbe: true,
        expectedVideoId: input.session.videoId,
        chunk,
        // `file_size` is stable for the whole transfer, so it is safe to pin per
        // chunk. We deliberately do NOT pass a duplicate `offset` header even
        // though Meta's Reels doc names it that way: core forces `file_offset`
        // and updates it on its own in-call resume, so a caller-supplied `offset`
        // would go stale mid-request. If Phase 2 shows this edge insists on
        // `offset`, core/http-upload.ts is the place that changes, not here.
        headers: {
          file_size: String(total),
          ...(input.contentType !== undefined
            ? { 'content-type': input.contentType }
            : {}),
        },
        ...(input.pageId !== undefined ? { pageId: input.pageId } : {}),
        ...(input.token !== undefined ? { token: input.token } : {}),
        ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
      });
    } catch (err) {
      const failure = classifyReelFailure(err, 'transfer');
      if (failure.kind !== 'transient' || resumes >= maxResumes) {
        throw wrapReelError(err, 'transfer');
      }
      requireActiveUpload(deps.signal, 'transfer');
      // A server-named wait longer than this call may hold the upload open is
      // surfaced with the wait attached, never re-driven into: the next chunk
      // would land inside the very window the server just announced.
      const serverWaitMs =
        failure.retryAfterMs !== undefined &&
        Number.isFinite(failure.retryAfterMs) &&
        failure.retryAfterMs > 0
          ? failure.retryAfterMs
          : undefined;
      if (serverWaitMs !== undefined && serverWaitMs > REEL_MAX_RESUME_WAIT_MS) {
        throw wrapReelError(err, 'transfer');
      }
      resumes += 1;
      // Rewind to the last acknowledged offset. Before the first successful chunk
      // that is 0, i.e. the same chunk is re-sent from its own start.
      offset = acknowledged;
      deps.logger.warn('reels.transfer.resume', {
        videoId: input.session.videoId,
        resumeFrom: offset,
        attempt: resumes,
        reason: failure.kind,
      });
      await reelResumeBackoff(deps, backoffMs, resumes, serverWaitMs);
      continue;
    }

    if (!matchesUploadVideo(res.data, input.session.videoId)) {
      throw localReelError(
        'transfer',
        'session',
        'validation',
        `The rupload acknowledgement did not identify this video. ${REEL_SESSION_TEXT}`,
      );
    }
    chunks += 1;
    // The transport can retry just the tail. A refusal at its start
    // acknowledges no new bytes but still preserves the earlier prefix.
    const resumed = res.ruploadOffset;
    const previous =
      resumed !== undefined &&
      Number.isSafeInteger(resumed) &&
      resumed > offset &&
      resumed < end
        ? resumed
        : offset;
    const reported = serverOffsetOf(res);
    // Offset-free success can acknowledge the whole chunk. An unreadable
    // acknowledgement gives us no safe byte from which to continue.
    if (reported === undefined && hasFileOffset(res.headers, res.data)) {
      throw localReelError(
        'transfer',
        'session',
        'validation',
        `The rupload host reported an unreadable offset for the chunk at ${String(previous)}. ${REEL_SESSION_TEXT}`,
      );
    }
    if (reported !== undefined && reported > total) {
      // Past the end of the file the server cannot possibly hold more bytes than
      // we own. Trusting it would exit the loop with `finalOffset > byteLength`
      // and report a clean upload for a transfer whose state we do not know.
      throw localReelError(
        'transfer',
        'session',
        'validation',
        `The rupload host reported offset ${String(reported)} for a ${String(total)}-byte Reel, which is past the end of the file. ${REEL_SESSION_TEXT}`,
      );
    }
    if (
      input.freshSession === true &&
      reported !== undefined &&
      reported > submittedEnd
    ) {
      throw localReelError(
        'transfer',
        'session',
        'validation',
        `The rupload host reported offset ${String(reported)} after only ${String(submittedEnd)} bytes of this new Reel were submitted. ${REEL_SESSION_TEXT}`,
      );
    }
    // A refusal can point back to bytes the host still needs. A refusal
    // that advances past this chunk's start contradicts its own offset.
    // Neither finishing nor guessing which bytes to resend is safe.
    if (reported !== undefined && reported > previous && chunkRefused(res)) {
      throw localReelError(
        'transfer',
        'session',
        'validation',
        `The rupload host refused the chunk at ${String(previous)} but reported a later offset of ${String(reported)}. ${REEL_SESSION_TEXT}`,
      );
    }
    if (reported !== undefined) {
      lastServerOffset = reported;
      if (reported < previous) {
        // The server rewound us: it never durably took the bytes we thought it
        // had. Honour it — arguing with the server's offset is how duplicate or
        // missing bytes happen.
        deps.logger.warn('reels.transfer.rewind', {
          videoId: input.session.videoId,
          from: previous,
          to: reported,
        });
      }
      offset = reported;
    } else if (chunkRefused(res)) {
      // A 2xx that says the chunk was NOT taken, with no offset to follow: the
      // bytes stay unacknowledged and the same chunk is re-sent. Advancing by our
      // own arithmetic would report a complete transfer — and let publishReel
      // finish a Reel — for bytes the host declined. The stall guard bounds it.
      offset = previous;
    } else {
      offset = end;
    }
    acknowledged = offset;

    reportReelProgress(deps, {
      progress: Math.min(offset, total),
      total,
      message: `reels: uploaded ${String(Math.min(offset, total))}/${String(total)} bytes`,
    });

    if (offset < total) requireActiveUpload(deps.signal, 'transfer');

    // Termination guard: a server offset that never advances would otherwise
    // hammer the edge forever. Bounded like the pagination loop guard — the loop
    // ALWAYS terminates, either by reaching `total` or by failing loudly here.
    if (offset > highWater) {
      highWater = offset;
      stalled = 0;
    } else {
      stalled += 1;
    }
    if (stalled > maxResumes) {
      throw localReelError(
        'transfer',
        'session',
        'validation',
        `The rupload host stopped advancing: ${String(stalled)} consecutive chunk POSTs left the offset at ${String(offset)} of ${String(total)} without passing its furthest acknowledged offset ${String(highWater)}. ${REEL_SESSION_TEXT}`,
      );
    }
    // A 2xx may still ask us to resend bytes, even after accepting part
    // of the chunk. Honour the same minimum as a transient transport fault.
    const wait =
      offset < end
        ? parseRetryAfterMs(res.headers['retry-after'], deps.clock.now())
        : undefined;
    if (wait !== undefined && wait > REEL_MAX_RESUME_WAIT_MS) {
      throw transferWaitError(wait);
    }
    if ((stalled > 0 || (wait ?? 0) > 0) && offset < total) {
      await reelResumeBackoff(deps, backoffMs, stalled, wait);
    }
  }

  return {
    videoId: input.session.videoId,
    byteLength: total,
    chunks,
    resumes,
    finalOffset: offset,
    serverReportedOffset: lastServerOffset !== undefined,
  };
}
