// Option normalisation, chunk planning and progress reporting (X10 split of `media-video.ts`).

import { errorMessageOf, planRuploadChunks } from '../../core/index.js';
import type { RuploadChunkPlan } from '../../core/index.js';
import {
  DEFAULT_CHUNK_SIZE,
  DEFAULT_MAX_RESUME_ATTEMPTS,
  DEFAULT_RESUME_BACKOFF_MS,
  DEFAULT_SESSION_TTL_MS,
  MAX_CHUNK_SIZE,
  MIN_CHUNK_SIZE,
} from './constants.js';
import { desyncError } from './errors.js';
import type { RequestScope, UploadProgress, VideoUploadDeps } from './model.js';

// ---------------------------------------------------------------------------
// Internal: normalization + chunk windowing
// ---------------------------------------------------------------------------

export function normalizeTtl(ttlMs: number | undefined): number {
  return ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0
    ? Math.floor(ttlMs)
    : DEFAULT_SESSION_TTL_MS;
}

export function normalizeChunkSize(chunkSize: number | undefined): number {
  if (chunkSize === undefined || !Number.isFinite(chunkSize) || chunkSize <= 0) {
    return DEFAULT_CHUNK_SIZE;
  }
  return Math.min(Math.max(Math.floor(chunkSize), MIN_CHUNK_SIZE), MAX_CHUNK_SIZE);
}

export function normalizeMaxResumes(max: number | undefined): number {
  if (max === undefined || !Number.isFinite(max) || max < 0) {
    return DEFAULT_MAX_RESUME_ATTEMPTS;
  }
  return Math.floor(max);
}

export function normalizeBackoff(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0)
    return DEFAULT_RESUME_BACKOFF_MS;
  return Math.floor(ms);
}

/**
 * The byte window to send next. The server-declared `end` wins whenever it is
 * sane (past `start`, no further than the file end) — the legacy edge expects
 * exactly the range it asked for. Nonsense or missing values fall back to one
 * `chunkSize` step, so a malformed response degrades instead of stalling
 * (CC-NET-2).
 */
export function clampWindow(
  start: number,
  end: number,
  total: number,
  chunkSize: number,
): number {
  const fallback = Math.min(start + chunkSize, total);
  if (!Number.isInteger(end) || end <= start || end > total) return fallback;
  return end;
}

/**
 * The chunk covering `[start, start + size)`. Slicing is delegated to F08's
 * `planRuploadChunks` (one chunker in the codebase) over just the current window,
 * then rebased onto the absolute file offset — O(1) per iteration, and the plan's
 * `fileOffset` is exactly the `file_offset` header the chunk must carry.
 */
export function nextChunk(
  data: Uint8Array,
  start: number,
  size: number,
): RuploadChunkPlan {
  const window = data.subarray(start, start + size);
  const plan = planRuploadChunks(window, Math.max(1, size))[0];
  if (plan === undefined) {
    throw desyncError(`empty chunk window at offset ${start}`);
  }
  return {
    fileOffset: start + plan.fileOffset,
    chunk: plan.chunk,
    index: plan.index,
    isLast: start + window.byteLength >= data.byteLength,
  };
}

/**
 * Feed the progress sink, defensively. A sink is ADVISORY: the tools layer
 * bridges it onto an MCP `progressToken` notification (CC-MCP-1), and that
 * notification can fail on a closing transport. A throwing sink must never fail
 * an upload whose bytes are already on Meta's side, so the throw is contained —
 * and logged, never silently dropped.
 */
export function reportProgress(
  deps: VideoUploadDeps,
  onProgress: UploadProgress | undefined,
  sent: number,
  total: number,
): void {
  if (onProgress === undefined) return;
  const failed = (err: unknown): void => {
    try {
      const logged: unknown = deps.logger?.warn(
        'progress sink threw — the upload continues',
        {
          sent,
          total,
          error: errorMessageOf(err),
        },
      );
      if (logged !== undefined) void Promise.resolve(logged).catch(() => undefined);
    } catch {
      // The advisory logger itself failed. Do not retry it or interrupt the upload.
    }
  };
  // A void callback can still be implemented by an async function. Attach
  // a rejection handler immediately without making the transfer wait.
  const notify: (sent: number, total: number) => unknown = onProgress;
  try {
    const result = notify(sent, total);
    if (result !== undefined) void Promise.resolve(result).catch(failed);
  } catch (err) {
    failed(err);
  }
}

export function scopeOf(scope: RequestScope): RequestScope {
  return {
    ...(scope.token !== undefined ? { token: scope.token } : {}),
    ...(scope.timeoutMs !== undefined ? { timeoutMs: scope.timeoutMs } : {}),
    ...(scope.signal !== undefined ? { signal: scope.signal } : {}),
  };
}
