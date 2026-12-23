// Reels three-phase publish flow for a Facebook Page (task V06, `api` layer).
//
// Reels are NOT "a video post with a flag". Meta gives them their own edge
// (`/{page-id}/video_reels`) and their own three-phase protocol, so this module
// is deliberately separate from the resumable *video* upload (task V05). The
// three phases:
//
//   1. start    POST /{page-id}/video_reels?upload_phase=start
//               → { video_id, upload_url }
//   2. transfer POST <upload_url on rupload.facebook.com>
//               raw binary, `Authorization: OAuth <token>` + offset headers,
//               resuming from the SERVER-reported offset (CC-MEDIA-2)
//   3. finish   POST /{page-id}/video_reels?upload_phase=finish
//               &video_id=…&video_state=PUBLISHED|DRAFT|SCHEDULED&description=…
//
// Design decisions (justified against the corpus):
//   * Dependency-injected, no module-level mutable state. Every function takes
//     {@link ReelsDeps} (an `FbRequestFn`, a `Logger`, a `Clock` and the two wire
//     settings it needs) so the tool layer owns lifetime and the tests own the
//     wire. The only module-level values are frozen constants and lookup tables.
//   * Every phase result is an EXPLICIT exported type. The tool layer (V03) maps
//     them to a `ToolResult`; this layer never shapes, truncates or redacts.
//   * The transfer loop follows the server's offset, not its own arithmetic. A
//     successful chunk response may report `file_offset`; when it does, that
//     number — not `offset + chunk.byteLength` — decides where the next chunk
//     starts, and a transient failure resumes from the last server-reported
//     offset (CC-MEDIA-2). `core/http-upload.ts` already resumes *inside* one
//     chunk POST; this loop resumes *across* chunks once that inner bound is
//     exhausted, so the two layers agree instead of competing.
//   * No local media probe (C10 / CC-MEDIA-9). We do not decode the file to
//     pre-check 9:16 / 540×960 / 3–90 s. Meta enforces the spec and we surface
//     its verdict with the PHASE NAMED, because "upload failed" without a phase
//     is unactionable: a start failure means permissions/params, a transfer
//     failure means bytes/session, a finish failure means the media or the
//     schedule was rejected.
//   * Scheduling is validated, never silently accepted (CC-SCHED-2/3). Graph
//     stores `scheduled_publish_time` as a UTC Unix timestamp; the Page's own
//     timezone only changes how Meta DISPLAYS it. We therefore echo the instant
//     back plus an explicit Page-timezone caveat rather than doing any local-time
//     arithmetic on the server.
//   * The rolling per-Page Reels publishing cap (CC-MEDIA-8) is MAPPED, not
//     swallowed: a cap error becomes a {@link ReelPublishError} whose
//     `reel.kind === 'quota'` and whose operator text names the cap and the
//     reset estimate, so the tool layer can say "quota exhausted, retry after …"
//     instead of "publish failed".
//
// Verified-vs-assumed boundary (read this before trusting a lifecycle claim):
// each {@link ReelLifecycleNote} and each quota signature row carries its own
// `verification` / `verified` flag. Anything marked `assumed` is an open Phase-2
// question (G-TOOL-3) and is written down here rather than guessed silently.
//
// X10 (ARC-09): the module is split by concern into src/api/media-reels/*; this
// barrel re-exports the public surface unchanged.

export {
  REEL_CHUNK_BYTES,
  REEL_EDGE,
  REEL_MAX_RESUME_ATTEMPTS,
  REEL_MAX_RESUME_WAIT_MS,
  REEL_PHASES,
  REEL_PROCESSING_NOTE,
  REEL_QUOTA_DEFAULT_RESET_MS,
  REEL_QUOTA_PER_24H,
  REEL_RESUME_BACKOFF_MS,
  REEL_SCHEDULE_MAX_LEAD_MS,
  REEL_SCHEDULE_MIN_LEAD_MS,
  REEL_TIMEZONE_CAVEAT,
  REEL_UPLOAD_PATH_PREFIX,
  REEL_VIDEO_STATES,
} from './constants.js';
export type { ReelPhase, ReelVideoState } from './constants.js';
export type { ReelsDeps } from './deps.js';
export {
  ReelPublishError,
  classifyReelFailure,
  isReelPublishError,
  isReelQuotaError,
  reelVerifyToolFor,
  wrapReelError,
} from './errors.js';
export type { ReelFailure, ReelFailureKind } from './errors.js';
export { REEL_LIFECYCLE_NOTES, reelLifecycleNotes } from './lifecycle.js';
export type { ReelLifecycleNote } from './lifecycle.js';
export { validateReelSchedule } from './schedule.js';
export type { ReelScheduleEcho } from './schedule.js';
export { ruploadPathForReel } from './inputs.js';
export { startReelUpload } from './start.js';
export type { ReelUploadSession, StartReelInput } from './start.js';
export { uploadReelBinary } from './transfer.js';
export type { ReelTransferResult, UploadReelBinaryInput } from './transfer.js';
export { REEL_QUOTA_NOTE, finishReelUpload } from './finish.js';
export type { FinishReelInput, ReelFinishResult } from './finish.js';
export { planReelPublish } from './plan.js';
export type { ReelPlan, ReelPlanInput } from './plan.js';
export { publishReel } from './publish.js';
export type { PublishReelInput, PublishReelResult } from './publish.js';
