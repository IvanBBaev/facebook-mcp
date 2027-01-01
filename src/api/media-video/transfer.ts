// Phase 2 — transfer, resuming from the server offset (CC-MEDIA-2) (X10 split of `media-video.ts`).

import {
  GraphApiError,
  conflictingFileOffsets,
  errorMessageOf,
  hasFileOffset,
  matchesUploadVideo,
  uploadRefused,
} from '../../core/index.js';
import type { FbResponse, RuploadRequest } from '../../core/index.js';
import { MAX_RESUME_WAIT_MS, RUPLOAD_HOST, ruploadPathForSession } from './constants.js';
import {
  assertNotTerminal,
  desyncError,
  isAbortError,
  isResumableUploadError,
  resumeExhaustedError,
  statusCheckStep,
  statusNextTool,
  statusVerifyTool,
} from './errors.js';
import type {
  TransferVideoUploadInput,
  VideoUploadDeps,
  VideoUploadSession,
} from './model.js';
import {
  clampWindow,
  nextChunk,
  normalizeBackoff,
  normalizeMaxResumes,
  reportProgress,
  scopeOf,
} from './options.js';
import { endOffsetFromResponse, offsetFromResponse } from './parse.js';
import { requireSession, requireUpdate } from './registry.js';
import { probeUpload } from './status.js';

// ---------------------------------------------------------------------------
// Phase 2 — transfer
// ---------------------------------------------------------------------------

/**
 * Wait before a resume attempt, honouring the caller's abort signal (CC-MCP-2).
 * A server-named wait is a minimum (RFC 9110): the longer of it and the local
 * backoff is slept, and it is honoured even when the local backoff is off.
 */
async function backoff(
  deps: VideoUploadDeps,
  attempt: number,
  signal: AbortSignal | undefined,
  serverWaitMs?: number,
): Promise<void> {
  const waitMs = Math.max(
    normalizeBackoff(deps.resumeBackoffMs) * attempt,
    serverWaitMs ?? 0,
  );
  if (waitMs === 0) return;
  await deps.clock.sleep(waitMs, signal);
}

/** The server-named wait a chunk fault carries (`Retry-After`), when it names one. */
function serverWaitOf(err: unknown): number | undefined {
  if (!(err instanceof GraphApiError)) return undefined;
  const ms = err.action?.retryAfterMs;
  return ms !== undefined && Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/**
 * A resumable chunk fault whose server-named wait exceeds {@link MAX_RESUME_WAIT_MS},
 * re-raised at once with that wait and the video id. The Graph identity and
 * category are kept verbatim; the original fault is the `cause`. No resume
 * attempt is spent and the session stays resumable.
 */
function deferredResumeError(
  err: GraphApiError,
  waitMs: number,
  videoId: string | undefined,
): GraphApiError {
  const guidance =
    `the upload host asked to wait ${String(Math.ceil(waitMs / 1000))} s before the next chunk — ` +
    `longer than one upload call holds open; wait at least that long, ${statusCheckStep(videoId)}, ` +
    `then restart the upload`;
  return new GraphApiError(err.message, {
    code: err.code,
    httpStatus: err.httpStatus,
    ...(err.subcode !== undefined ? { subcode: err.subcode } : {}),
    ...(err.type !== undefined ? { type: err.type } : {}),
    ...(err.fbtraceId !== undefined ? { fbtraceId: err.fbtraceId } : {}),
    ...(err.userTitle !== undefined ? { userTitle: err.userTitle } : {}),
    ...(err.userMessage !== undefined ? { userMessage: err.userMessage } : {}),
    action: {
      category: err.action?.category ?? 'transient',
      retryable: true,
      operatorText: guidance,
      retryAfterMs: waitMs,
      ...statusNextTool(videoId),
    },
    cause: err,
  });
}

/**
 * Push the file's bytes, resuming from the SERVER's offset on a transient fault.
 * Idempotent per call: it always starts from the session's server-confirmed
 * offset, so calling it again after a failure continues instead of restarting
 * (CC-MEDIA-2). Returns the session once every byte is confirmed (`transferred`).
 */
export async function transferVideoUpload(
  deps: VideoUploadDeps,
  input: TransferVideoUploadInput,
): Promise<VideoUploadSession> {
  const opened = requireSession(deps.sessions, input.uploadSessionId);
  assertNotTerminal(opened);
  // Another transfer can finish or discover a discarded video while a
  // response is in flight. A late chunk must never reopen that session.
  const assertOpen = (): void =>
    assertNotTerminal(requireSession(deps.sessions, input.uploadSessionId));
  if (input.data.byteLength !== opened.totalBytes) {
    throw desyncError(
      `data is ${input.data.byteLength} byte(s) but the session declared ${opened.totalBytes}`,
    );
  }

  const total = opened.totalBytes;
  const maxResumes = normalizeMaxResumes(deps.maxResumeAttempts);
  const scope = scopeOf(input);
  input.signal?.throwIfAborted();
  let session = requireUpdate(deps.sessions, input.uploadSessionId, {
    phase: total > opened.startOffset ? 'transferring' : 'transferred',
  });
  let start = session.startOffset;
  let end = session.endOffset;
  let resumes = session.resumes;

  // Termination: each iteration either strictly increases `start` (bounded by
  // `total`) or consumes one of the finitely many resume attempts. Neither a
  // never-advancing offset nor an endlessly failing edge can loop forever.
  while (start < total) {
    // A progress callback may have cancelled after the previous receipt.
    input.signal?.throwIfAborted();
    assertOpen();
    const window = clampWindow(start, end, total, session.chunkSize);
    const plan = nextChunk(input.data, start, window - start);
    const req: RuploadRequest = {
      protocol: 'rupload',
      method: 'POST',
      host: RUPLOAD_HOST,
      path: ruploadPathForSession(session.uploadSessionId, deps.settings.apiVersion),
      fileOffset: plan.fileOffset,
      chunk: plan.chunk,
      headers: { file_size: String(total) },
      // The transport can probe and resend a tail before this loop sees
      // the result. Bind those receipts to the reservation as well.
      ...(session.videoId !== undefined ? { expectedVideoId: session.videoId } : {}),
      acceptCompletedProbe: true,
      pageId: session.pageId,
      // The video id rides on the session from `start`, so the status read can
      // show how far the bytes got; without one no read can (C2).
      ...statusVerifyTool(session.videoId),
      ...scope,
    };

    let res: FbResponse<unknown>;
    try {
      res = await deps.fbRequest<unknown>(req);
    } catch (err) {
      assertOpen();
      // Cancellation: keep the session exactly as it is so the caller can resume
      // or report progress. Whether the in-flight chunk landed is unknowable, but
      // chunks are offset-idempotent, so re-reading the offset later resolves it.
      if (isAbortError(err) || input.signal?.aborted === true) {
        deps.sessions.update(input.uploadSessionId, { lastError: errorMessageOf(err) });
        input.signal?.throwIfAborted();
        throw err;
      }
      if (!isResumableUploadError(err)) {
        deps.sessions.update(input.uploadSessionId, {
          phase: 'failed',
          lastError: errorMessageOf(err),
        });
        throw err;
      }
      // A server-named wait longer than this call may hold the upload open is
      // surfaced, not re-driven into: the next chunk would land inside the very
      // window the server just announced, and every resume would repeat it.
      const serverWaitMs = serverWaitOf(err);
      if (
        err instanceof GraphApiError &&
        serverWaitMs !== undefined &&
        serverWaitMs > MAX_RESUME_WAIT_MS
      ) {
        deps.sessions.update(input.uploadSessionId, { lastError: errorMessageOf(err) });
        throw deferredResumeError(err, serverWaitMs, session.videoId);
      }
      if (resumes >= maxResumes) {
        deps.sessions.update(input.uploadSessionId, {
          phase: 'failed',
          lastError: errorMessageOf(err),
        });
        throw resumeExhaustedError(
          `offset ${start} of ${total}`,
          resumes,
          session.videoId,
          err,
        );
      }

      resumes += 1;
      session = requireUpdate(deps.sessions, input.uploadSessionId, {
        resumes,
        lastError: errorMessageOf(err),
      });
      deps.logger?.warn('video chunk failed — resuming from the server offset', {
        uploadSessionId: session.uploadSessionId,
        attempt: resumes,
        offset: start,
      });
      await backoff(deps, resumes, input.signal, serverWaitMs);
      input.signal?.throwIfAborted();
      assertOpen();

      // Re-read the authoritative offset instead of replaying the chunk. A probe
      // fault leaves `start` alone (the same window is simply re-sent) so a broken
      // probe never masks the upload fault it was called about. Without a video id
      // there is nothing to probe, so the current window is simply re-sent.
      const videoId = session.videoId;
      if (videoId !== undefined) {
        const probed = await probeUpload(deps, {
          videoId,
          pageId: session.pageId,
          ...scope,
        });
        assertOpen();
        if (typeof probed === 'string') {
          // A terminal status can still carry the byte count of the discarded upload.
          input.signal?.throwIfAborted();
          const detail = `video '${videoId}' ${probed} during transfer`;
          deps.sessions.update(input.uploadSessionId, {
            phase: 'discarded',
            lastError: detail,
          });
          throw desyncError(detail, err);
        }
        if (probed !== undefined && probed <= total) {
          start = probed;
          // Persist the server's word at once. A progress read, a `finish`, or a
          // second `transfer` call must see the offset this loop is about to
          // resume from — not the pre-failure one it has already superseded.
          session = requireUpdate(deps.sessions, input.uploadSessionId, {
            startOffset: start,
          });
        }
      }
      end = 0; // force the chunkSize fallback window until the server declares one
      continue;
    }

    // An injected transport can also return an unchecked receipt.
    assertOpen();
    if (!matchesUploadVideo(res.data, session.videoId)) {
      const detail = 'upload acknowledgement named another video';
      deps.sessions.update(input.uploadSessionId, { phase: 'failed', lastError: detail });
      throw desyncError(detail);
    }
    // A refusal applies to the actual POST. The transport may already have
    // confirmed a prefix before resending just the tail of this window.
    const refused = uploadRefused(res.data);
    const reported = offsetFromResponse(res);
    // Only an absent position can acknowledge the whole window by default.
    // A malformed or contradictory receipt cannot justify skipping bytes.
    if (
      conflictingFileOffsets(res.headers, res.data) ||
      (reported === undefined && hasFileOffset(res.headers, res.data))
    ) {
      const detail = 'unreadable or conflicting upload offsets';
      deps.sessions.update(input.uploadSessionId, { phase: 'failed', lastError: detail });
      throw desyncError(detail);
    }
    const postedFrom = res.ruploadOffset ?? start;
    if (refused && reported !== undefined && reported > postedFrom) {
      const detail = `server refused the chunk but reported progress to ${reported}`;
      deps.sessions.update(input.uploadSessionId, { phase: 'failed', lastError: detail });
      throw desyncError(detail);
    }
    const acked = reported ?? (refused ? postedFrom : window);
    if (acked > total) {
      // A session that declared `total` bytes cannot have received more: the
      // server is describing some other file or some other session. Clamping
      // this to "done" would finish — and possibly publish — a video that is
      // not the caller's (CC-MEDIA-3).
      const detail = `server offset ${acked} is past the ${total}-byte file end`;
      deps.sessions.update(input.uploadSessionId, { phase: 'failed', lastError: detail });
      throw desyncError(detail);
    }
    if (acked <= start) {
      // No forward progress: a stall (the same offset again) or a rewind (the
      // server wants an EARLIER window again — its offset is authoritative,
      // CC-MEDIA-2). Both consume a resume attempt, so the budget — not the
      // loop — decides when to give up; a rewind additionally moves `start`
      // back to the server's word so the next chunk re-sends what it lost.
      const stalled = acked === start;
      const detail = stalled
        ? `server offset did not advance past ${start}`
        : `server offset rewound from ${start} to ${acked}`;
      // The budget limits automatic retries. A later explicit transfer still
      // needs the server's latest window, even when this call must stop.
      if (!stalled) {
        start = acked;
        end = clampWindow(
          start,
          endOffsetFromResponse(res) ?? -1,
          total,
          session.chunkSize,
        );
        // A rewind can arrive as the caller cancels. Keep the receipt without
        // charging a retry or replacing the cancellation with a budget error.
        if (input.signal?.aborted === true) {
          deps.sessions.update(input.uploadSessionId, {
            startOffset: start,
            endOffset: end,
          });
          input.signal.throwIfAborted();
        }
      }
      if (resumes >= maxResumes) {
        deps.sessions.update(input.uploadSessionId, {
          phase: 'failed',
          ...(stalled ? {} : { startOffset: start, endOffset: end }),
          lastError: detail,
        });
        throw resumeExhaustedError(
          stalled
            ? `server offset stuck at ${start} of ${total}`
            : `${detail} of ${total}`,
          resumes,
          session.videoId,
        );
      }
      resumes += 1;
      if (stalled) {
        session = requireUpdate(deps.sessions, input.uploadSessionId, {
          resumes,
          lastError: detail,
        });
        await backoff(deps, resumes, input.signal);
        end = 0;
        continue;
      }
      session = requireUpdate(deps.sessions, input.uploadSessionId, {
        startOffset: start,
        endOffset: end,
        resumes,
        lastError: detail,
      });
      deps.logger?.warn(
        'video chunk window rewound by the server — re-sending from its offset',
        {
          uploadSessionId: session.uploadSessionId,
          attempt: resumes,
          offset: start,
        },
      );
      continue;
    }

    start = acked;
    end = clampWindow(start, endOffsetFromResponse(res) ?? -1, total, session.chunkSize);
    session = requireUpdate(deps.sessions, input.uploadSessionId, {
      startOffset: start,
      endOffset: end,
      resumes,
      phase: start >= total ? 'transferred' : 'transferring',
    });
    reportProgress(deps, input.onProgress, start, total);
    // The final progress sink can already have issued an explicit finish.
    // Do not overwrite that request's state with another transfer update.
    if (start === total) return session;
  }

  return requireUpdate(deps.sessions, input.uploadSessionId, {
    startOffset: start,
    endOffset: start,
    resumes,
    phase: 'transferred',
  });
}
