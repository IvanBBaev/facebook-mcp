// Resumable video upload for Page videos (task V05, `api` layer).
//
// A three-phase state machine over the Graph video edge, driven entirely through
// an injected `FbRequestFn` + `Clock`. It owns no HTTP, no ambient context and no
// knowledge of MCP — the tools layer maps `onProgress` onto a progress token and
// shapes the result (CC-MCP-1); this module only reports numbers.
//
//   start     POST /{page-id}/videos  `upload_phase=start`  -> `upload_session_id`,
//             `video_id` and the FIRST byte window the server asks for
//   transfer  POST /video-upload/{version}/{upload-session-id} on the rupload
//             host — raw binary chunk bodies, each carrying its own
//             `file_offset`, until the server-declared window closes
//   finish    POST /{page-id}/videos  `upload_phase=finish` -> the video id
//
// Design decisions (justified against the corpus):
//   * PROTOCOL SHAPE. `start`/`finish` are ordinary form POSTs on the legacy video
//     edge (`graph-video`), while the bytes ride the raw-binary rupload protocol
//     (`RuploadRequest`) so chunk transfer reuses F08's offset-resume transport
//     instead of a second chunker. ✎ verify: doc 03 also documents the modern
//     Resumable Upload API (`POST /{app-id}/uploads` -> chunked -> a
//     `fbuploader_video_file_chunk` handle passed to the publish call). The two
//     differ only in WHERE the session is created; the state machine below is
//     identical, so switching is a change to `startVideoUpload`'s request only.
//   * SERVER-AUTHORITATIVE OFFSETS (CC-MEDIA-2). The next chunk is always the
//     window the SERVER last declared (`start_offset`/`end_offset`), never a
//     client-side running count. A transient chunk failure therefore does not
//     restart the upload and does not replay a chunk: it re-reads the current
//     offset from the server (the status probe's `bytes_transferred`) and
//     continues from there. Chunks are offset-idempotent, so a re-sent chunk is
//     harmless if the fault happened after the write landed.
//   * BOUNDED AND ALWAYS TERMINATING. One resume counter spans the whole
//     transfer and never resets. Every loop iteration either strictly advances
//     the server-confirmed offset or consumes one resume attempt, so a server
//     that keeps answering with the same offset cannot spin the loop — it exhausts
//     the budget and fails loudly.
//   * NO SILENT RE-CREATE (CC-MEDIA-3). A lost or desynced session surfaces as a
//     "restart the upload" error. Re-creating a session behind the caller's back
//     would risk a duplicate video, so it is never done here.
//   * SESSIONS ARE PROCESS-LOCAL (CC-MEDIA-1). The registry is an in-memory Map
//     created per factory call — no module-level mutable state, nothing survives a
//     restart, and nothing is persisted to disk. A server restart mid-upload means
//     the upload must be restarted, and the note says so.
//   * TIME IS INJECTED. Every timestamp and every backoff wait reads the injected
//     `Clock`; `Date.now()` is never called, so TTL eviction is testable.
//   * FINISHED != PUBLISHED (CC-MEDIA-3/-7). `finish` returns a video id, not a
//     playable video. Results carry an explicit note and `getVideoStatus` maps the
//     `status` object onto a small discriminated union so a caller can poll
//     instead of assuming success.
//
// X10 (ARC-09): the module is split by concern into src/api/media-video/*; this
// barrel re-exports the public surface unchanged.

export {
  CREATED_NOT_READY_NOTE,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_MAX_RESUME_ATTEMPTS,
  DEFAULT_RESUME_BACKOFF_MS,
  DEFAULT_SESSION_TTL_MS,
  MAX_CHUNK_SIZE,
  MAX_RESUME_WAIT_MS,
  MIN_CHUNK_SIZE,
  SESSION_DESYNC_NOTE,
  SESSION_FINISHED_NOTE,
  SESSION_FINISH_UNCONFIRMED_NOTE,
  SESSION_LOST_NOTE,
  STATUS_NOTES,
  VIDEO_STATUS_FIELDS,
  VIDEO_UPLOAD_PATH_PREFIX,
  ruploadPathForSession,
} from './constants.js';
export type {
  FinishVideoUploadInput,
  FinishVideoUploadResult,
  StartVideoUploadInput,
  TransferVideoUploadInput,
  UploadProgress,
  UploadSessionInit,
  UploadSessionPatch,
  UploadSessionRegistry,
  UploadSessionRegistryDeps,
  UploadVideoInput,
  UploadVideoResult,
  VideoErrorStatus,
  VideoProcessingStatus,
  VideoReadyStatus,
  VideoStatus,
  VideoStatusDeps,
  VideoStatusInput,
  VideoUploadDeps,
  VideoUploadPhase,
  VideoUploadSession,
  VideoUploadingStatus,
} from './model.js';
export { isResumableUploadError } from './errors.js';
export { createUploadSessionRegistry } from './registry.js';
export { startVideoUpload } from './start.js';
export { transferVideoUpload } from './transfer.js';
export { finishVideoUpload } from './finish.js';
export { uploadVideo } from './upload.js';
export { getVideoStatus, mapVideoStatus, readUploadOffset } from './status.js';
