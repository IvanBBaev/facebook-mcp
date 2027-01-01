// Session, dependency, input and result shapes (X10 split of `media-video.ts`).

import type { Clock, FbRequestFn, Logger, Settings } from '../../core/index.js';

// ---------------------------------------------------------------------------
// Public types — session registry
// ---------------------------------------------------------------------------

/**
 * Where an upload session currently is. `transferred` = all bytes in, `finish`
 * not yet called. `finish_unconfirmed` is terminal: a `finish` may have landed
 * (lost answer, 5xx, or a 2xx without a video id), so the session refuses any
 * further `finish` or transfer. `discarded` is terminal too: the server reported
 * the video failed or expired. Other `failed` sessions stay resumable or
 * re-finishable after a fault that provably did not create a video.
 */
export type VideoUploadPhase =
  | 'started'
  | 'transferring'
  | 'transferred'
  | 'finished'
  | 'finish_unconfirmed'
  | 'discarded'
  | 'failed';

/**
 * Progress sink: `sent` is the byte count the SERVER has confirmed, `total` the
 * file size. Called once per accepted chunk. Deliberately a bare callback — the
 * `api` layer must not know that a progress token exists (CC-MCP-1).
 */
export type UploadProgress = (sent: number, total: number) => void;

/** One in-flight (or just-finished) resumable upload. Immutable snapshot. */
export interface VideoUploadSession {
  readonly uploadSessionId: string;
  readonly pageId: string;
  /** Known as soon as `start` returns it; confirmed again by `finish`. */
  readonly videoId?: string;
  readonly totalBytes: number;
  /** Server-confirmed `start_offset` — also the number of bytes transferred so far. */
  readonly startOffset: number;
  /** Server-declared `end_offset` for the NEXT chunk (exclusive upper bound). */
  readonly endOffset: number;
  readonly chunkSize: number;
  readonly phase: VideoUploadPhase;
  /** Resume attempts consumed so far by this session. */
  readonly resumes: number;
  /** Creation time, from the injected clock. */
  readonly createdAt: number;
  /** Last-activity time, from the injected clock; drives TTL eviction. */
  readonly updatedAt: number;
  /** Last failure message seen, for progress/diagnostic reporting. */
  readonly lastError?: string;
}

/** Fields needed to register a session; offsets default to the start of the file. */
export interface UploadSessionInit {
  readonly uploadSessionId: string;
  readonly pageId: string;
  readonly totalBytes: number;
  readonly chunkSize: number;
  readonly startOffset?: number;
  readonly endOffset?: number;
  readonly videoId?: string;
}

/** Mutable subset of a session. Absent keys are left untouched. */
export interface UploadSessionPatch {
  readonly startOffset?: number;
  readonly endOffset?: number;
  readonly phase?: VideoUploadPhase;
  readonly resumes?: number;
  readonly videoId?: string;
  readonly lastError?: string;
}

/**
 * In-memory session store. Reads (`get`/`list`/`size`) evict expired entries
 * first, so an expired session is indistinguishable from an unknown one — the
 * caller gets one behaviour ("restart the upload") for both (CC-MEDIA-1).
 */
export interface UploadSessionRegistry {
  /** Register (or replace) a session, stamping `createdAt`/`updatedAt` from the clock. */
  create(init: UploadSessionInit): VideoUploadSession;
  /** Look a session up, evicting expired entries first. */
  get(uploadSessionId: string): VideoUploadSession | undefined;
  /** Apply a patch and refresh `updatedAt`; `undefined` when the session is gone. */
  update(
    uploadSessionId: string,
    patch: UploadSessionPatch,
  ): VideoUploadSession | undefined;
  /** Drop a session; `true` when one was actually removed. */
  remove(uploadSessionId: string): boolean;
  /** Every live session, insertion-ordered. */
  list(): readonly VideoUploadSession[];
  /** Evict every session idle longer than the TTL; returns the evicted ids. */
  evictExpired(): readonly string[];
  /** Number of live sessions. */
  size(): number;
  /** The configured TTL in ms (documented, so a caller can report it). */
  readonly ttlMs: number;
}

/** Registry dependencies. Time is injected; `Date.now()` is never used. */
export interface UploadSessionRegistryDeps {
  readonly clock: Clock;
  /** Override the idle TTL; non-finite/non-positive values fall back to the default. */
  readonly ttlMs?: number;
}

// ---------------------------------------------------------------------------
// Public types — state machine
// ---------------------------------------------------------------------------

/** Dependencies of the upload state machine. No ambient context, no HTTP. */
export interface VideoUploadDeps {
  readonly fbRequest: FbRequestFn;
  readonly clock: Clock;
  readonly sessions: UploadSessionRegistry;
  /**
   * The configured API version, needed because the rupload path carries it as
   * its SECOND segment ({@link ruploadPathForSession}) and core deliberately
   * does not inject one for this protocol.
   */
  readonly settings: Pick<Settings, 'apiVersion'>;
  readonly logger?: Logger;
  /** Bound on resume attempts for one transfer (default {@link DEFAULT_MAX_RESUME_ATTEMPTS}). */
  readonly maxResumeAttempts?: number;
  /** Base backoff before a resume attempt (default {@link DEFAULT_RESUME_BACKOFF_MS}); 0 disables waiting. */
  readonly resumeBackoffMs?: number;
}

/** Per-request scoping shared by every phase (token/page/timeout/abort seams). */
export interface RequestScope {
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface StartVideoUploadInput extends RequestScope {
  readonly pageId: string;
  /** Total size of the file being uploaded, in bytes. Must be a positive integer. */
  readonly totalBytes: number;
  /** Preferred chunk size; clamped into [{@link MIN_CHUNK_SIZE}, {@link MAX_CHUNK_SIZE}]. */
  readonly chunkSize?: number;
  /** Optional original file name, passed through as `file_name`. */
  readonly fileName?: string;
}

export interface TransferVideoUploadInput extends RequestScope {
  readonly uploadSessionId: string;
  /** The whole file. Must match the session's `totalBytes`; views are not copied. */
  readonly data: Uint8Array;
  readonly onProgress?: UploadProgress;
}

export interface FinishVideoUploadInput extends RequestScope {
  readonly uploadSessionId: string;
  readonly description?: string;
  readonly title?: string;
  /** `false` to create an unpublished video; omitted means the edge default. */
  readonly published?: boolean;
  /** Unix seconds for a scheduled publish. */
  readonly scheduledPublishTime?: number;
  /** The organic `targeting` object, already serialized by the planner. */
  readonly targeting?: string;
}

/** What `finish` produced. `note` is always present: created is not ready (CC-MEDIA-7). */
export interface FinishVideoUploadResult {
  readonly videoId: string;
  readonly uploadSessionId: string;
  readonly totalBytes: number;
  /** Resume attempts the transfer consumed — worth surfacing on a flaky network. */
  readonly resumes: number;
  /** The edge's own `success` flag when it sent one, else `true` (a video id came back). */
  readonly success: boolean;
  readonly note: string;
}

export interface UploadVideoInput extends RequestScope {
  readonly pageId: string;
  readonly data: Uint8Array;
  readonly description?: string;
  readonly title?: string;
  readonly published?: boolean;
  readonly scheduledPublishTime?: number;
  readonly targeting?: string;
  readonly chunkSize?: number;
  readonly fileName?: string;
  readonly onProgress?: UploadProgress;
}

/** One-call result: the `finish` result plus the byte count actually transferred. */
export interface UploadVideoResult extends FinishVideoUploadResult {
  readonly bytesSent: number;
}

// ---------------------------------------------------------------------------
// Public types — status probe
// ---------------------------------------------------------------------------

/** Status-probe dependencies — a structural subset of {@link VideoUploadDeps}. */
export interface VideoStatusDeps {
  readonly fbRequest: FbRequestFn;
  readonly logger?: Logger;
}

export interface VideoStatusInput extends RequestScope {
  readonly videoId: string;
  /** Page whose token should be resolved for the read (per-page token resolver — C1). */
  readonly pageId?: string;
}

/** Bytes are still arriving; the upload is not complete. */
export interface VideoUploadingStatus {
  readonly kind: 'uploading';
  readonly videoId: string;
  /** Server-reported `bytes_transferred`, when present. */
  readonly bytesTransferred?: number;
  readonly note: string;
}

/** Bytes are in; Meta is transcoding. NOT playable yet (CC-MEDIA-7). */
export interface VideoProcessingStatus {
  readonly kind: 'processing';
  readonly videoId: string;
  readonly note: string;
}

/** Processing finished. Whether it is LIVE is the publishing phase's business. */
export interface VideoReadyStatus {
  readonly kind: 'ready';
  readonly videoId: string;
  /** Raw publishing-phase status/publish_status, when present. */
  readonly publishStatus?: string;
  readonly note: string;
}

/** A phase reported an error. Terminal — re-uploading is a caller decision. */
export interface VideoErrorStatus {
  readonly kind: 'error';
  readonly videoId: string;
  readonly message: string;
  readonly note: string;
}

/** The four states a caller must distinguish. Discriminant is `kind`. */
export type VideoStatus =
  VideoUploadingStatus | VideoProcessingStatus | VideoReadyStatus | VideoErrorStatus;
