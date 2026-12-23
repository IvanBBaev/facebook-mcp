// Injected dependencies (X10 split of `media-reels.ts`).

import type {
  Clock,
  FbRequestFn,
  Logger,
  ProgressReporter,
  Settings,
} from '../../core/index.js';

// ---------------------------------------------------------------------------
// 2. Injected dependencies
// ---------------------------------------------------------------------------

/**
 * Everything this module needs from the outside. `settings` is a `Pick` rather
 * than the whole `Settings` so a caller can pass `ctx.settings` directly while a
 * test builds a two-field literal — no fake config object required.
 */
export interface ReelsDeps {
  readonly fbRequest: FbRequestFn;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly settings: Pick<Settings, 'apiVersion' | 'hosts'>;
  /** Cancellation seam (MCP cancel / shutdown); forwarded to every request. */
  readonly signal?: AbortSignal;
  /** Optional byte-level progress for long transfers. */
  readonly onProgress?: ProgressReporter;
  /** Chunk size override; defaults to {@link REEL_CHUNK_BYTES}. */
  readonly chunkBytes?: number;
  /** Resume budget override; defaults to {@link REEL_MAX_RESUME_ATTEMPTS}. */
  readonly maxResumeAttempts?: number;
  /** Base re-drive backoff; defaults to {@link REEL_RESUME_BACKOFF_MS}. 0 disables the local backoff (a server-named wait is still honoured). */
  readonly resumeBackoffMs?: number;
}
