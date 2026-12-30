// Failure classification and Reels errors (CC-MEDIA-8 / CC-MEDIA-9) (X10 split of `media-reels.ts`).

import { DEFAULT_THROTTLE_RETRY_AFTER_MS, GraphApiError } from '../../core/index.js';
import type { ErrorAction, ErrorCategory, GraphApiErrorInit } from '../../core/index.js';
import { REEL_QUOTA_DEFAULT_RESET_MS, REEL_QUOTA_PER_24H } from './constants.js';
import type { ReelPhase, ReelVideoState } from './constants.js';
import { isAbortError, messageOf } from './parse.js';

// ---------------------------------------------------------------------------
// 3. Failure classification (CC-MEDIA-8 / CC-MEDIA-9)
// ---------------------------------------------------------------------------

/**
 * The Reels-level meaning of a failure. This is FINER than the frozen
 * `ErrorCategory` in `core/types.ts`, which has no `quota` member — we do not
 * widen a frozen contract from the `api` layer, so the Reels-specific verdict
 * rides here and the frozen `ErrorAction.category` keeps its nearest legal value.
 *
 *   * `quota`       — the rolling Reels publishing cap (CC-MEDIA-8).
 *   * `schedule`    — a `scheduled_publish_time` this module rejected locally.
 *   * `constraint`  — Meta rejected the media or the params (spec violation).
 *   * `session`     — the upload session desynced/expired; restart from `start`.
 *   * `transient`   — transport fault; the same phase may be retried.
 *   * `ambiguous`   — the write may have landed; verify, never re-publish (C2).
 *   * `passthrough` — no Reels-specific meaning; read `error.action.category`.
 */
export type ReelFailureKind =
  | 'quota'
  | 'schedule'
  | 'constraint'
  | 'session'
  | 'transient'
  | 'ambiguous'
  | 'passthrough';

/** The mapped verdict for one failure. Attached to every {@link ReelPublishError}. */
export interface ReelFailure {
  readonly kind: ReelFailureKind;
  readonly phase: ReelPhase;
  /** Nearest legal member of the frozen `ErrorCategory` union. */
  readonly category: ErrorCategory;
  readonly retryable: boolean;
  readonly operatorText: string;
  /** Surfaced estimate only — never a sleep instruction (CC-NET-3). */
  readonly retryAfterMs?: number;
  /** Suggested next tool for the model, when this module can improve on Graph's. */
  readonly nextTool?: string;
  /** Id of the matched quota signature (only when `kind === 'quota'`). */
  readonly signatureId?: string;
  /** false ⇒ the mapping rests on an inferred, not doc-confirmed, signature. */
  readonly verified: boolean;
  /**
   * The reserved `video_id` the failure concerns, once one exists (finish
   * phase). It is the only handle that addresses the Reel on
   * `GET /{video-id}?fields=status`, so an operator verifying an ambiguous
   * publish needs it.
   */
  readonly videoId?: string;
}

/**
 * A `{code, subcode}` family the rolling Reels cap is known or expected to
 * arrive on.
 *
 * `codeOnly: false` means the code family is SHARED with unrelated throttles, so
 * the row only fires when the message also names the Reels cap. That gate is
 * deliberate: mapping a bare 60-second app throttle to "Reels quota exhausted"
 * would tell the operator to wait a day for something that clears in a minute.
 *
 * Today every row is message-gated, because no `{code, subcode}` pair is
 * documented as Reels-cap-exclusive. ✎ Phase 2: once a live run pins one down,
 * flip its `codeOnly` to true and the mapping stops depending on Meta's wording.
 */
interface ReelQuotaSignature {
  readonly id: string;
  readonly code: number;
  /** Inclusive upper bound for a code RANGE; omitted ⇒ exact `code` match. */
  readonly codeMax?: number;
  /** Exact subcode requirement; omitted ⇒ any subcode. */
  readonly subcode?: number;
  readonly codeOnly: boolean;
  /** true ⇒ the code family itself is documented; false ⇒ inferred. */
  readonly verified: boolean;
  readonly note: string;
}

const REEL_QUOTA_SIGNATURES: readonly ReelQuotaSignature[] = [
  {
    id: 'quota-buc-family',
    code: 80000,
    codeMax: 80099,
    codeOnly: false,
    verified: true,
    note: 'Business-use-case rate-limit family; the Reels bucket reports here.',
  },
  {
    id: 'quota-page-throttle',
    code: 32,
    codeOnly: false,
    verified: true,
    note: 'Page-level throttle; shared with non-Reels traffic, hence message-gated.',
  },
  {
    id: 'quota-app-throttle',
    code: 4,
    codeOnly: false,
    verified: true,
    note: 'App-level throttle; shared with non-Reels traffic, hence message-gated.',
  },
  {
    id: 'quota-policy-block',
    code: 368,
    codeOnly: false,
    verified: false,
    note: 'Temporary policy block; ✎ assumed to be one of the shapes the cap takes.',
  },
];

/**
 * Message shapes Graph uses for the cap. ✎ Assumed (wording is not a contract) —
 * which is why {@link ReelFailure.verified} is false for a message-only match.
 */
const REEL_QUOTA_MESSAGE_PATTERNS: readonly RegExp[] = [
  /reach(?:ed|ing)?[^.]{0,80}(?:limit|maximum|max|cap|quota)[^.]{0,80}reels?/i,
  /reels?[^.]{0,80}(?:limit|cap|quota)[^.]{0,80}(?:reach(?:ed)?|exceed(?:ed)?|hit)/i,
  /(?:daily|24[\s-]?hours?|per[\s-]?day)[^.]{0,60}reels?[^.]{0,60}(?:limit|cap|quota)/i,
  /reels?[^.]{0,60}(?:per|in)[^.]{0,20}24[\s-]?hours?/i,
];

function namesReelCap(message: string): boolean {
  return REEL_QUOTA_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}

function matchQuotaSignature(
  code: number,
  subcode: number | undefined,
): ReelQuotaSignature | undefined {
  return REEL_QUOTA_SIGNATURES.find((row) => {
    const upper = row.codeMax ?? row.code;
    if (code < row.code || code > upper) return false;
    return row.subcode === undefined || row.subcode === subcode;
  });
}

/**
 * True when this error is the rolling Reels publishing cap rather than a generic
 * failure. Exported so the tool layer can branch without re-deriving the rules.
 */
export function isReelQuotaError(err: unknown): boolean {
  if (err instanceof ReelPublishError) return err.reel.kind === 'quota';
  if (!(err instanceof GraphApiError)) return false;
  const row = matchQuotaSignature(err.code, err.subcode);
  if (row?.codeOnly === true) return true;
  if (!namesReelCap(err.message)) return false;
  if (row !== undefined) return true;

  // No code family corroborates the wording, so the message is the only signal
  // left - and Meta rejects an out-of-spec Reel in the cap's own vocabulary
  // ("the Reels duration limit ... reached"). The cap itself always arrives as a
  // throttle, a policy block or an undocumented code; it is never reported as a
  // parameter validation failure. So when core has already read the error as
  // validation/not_found, that verdict outranks the wording: the file is out of
  // spec, and answering "wait ~24 h" would bury a fix that takes a minute.
  // Anything else keeps the message-only path, which is what catches a genuine
  // cap on a code Meta has not documented (`quota-message-only`).
  const category = err.action?.category;
  return category !== 'validation' && category !== 'not_found';
}

function quotaOperatorText(retryAfterMs: number | undefined, estimated: boolean): string {
  const window = `Reels publishing quota exhausted for this Page: Meta caps API-published Reels at ${String(REEL_QUOTA_PER_24H)} per rolling 24 h.`;
  const when =
    retryAfterMs === undefined
      ? 'Graph gave no reset estimate.'
      : estimated
        ? `Graph did not supply an ETA, so assume at most ${String(Math.round(REEL_QUOTA_DEFAULT_RESET_MS / 60_000))} minutes — a slot frees as the oldest recent publish ages out of the window.`
        : `Graph estimates access returns in about ${String(Math.round(retryAfterMs / 60_000))} minutes.`;
  return `${window} ${when} Nothing was published by this call. Do not retry in a loop — check facebook_usage and re-run once a slot is free.`;
}

/** Text for a session that can no longer be resumed (CC-MEDIA-1/3). */
export const REEL_SESSION_TEXT =
  'The Reels upload session can no longer be resumed (offset desync or expiry). Upload state lives in memory for one server lifetime only — restart from the start phase with a fresh session; do not silently re-create one mid-flight.';

function constraintText(phase: ReelPhase, message: string): string {
  const spec =
    'Reels constraints Meta enforces server-side: 9:16 aspect, at least 540×960, 3–90 s duration, MP4/MOV.';
  const where =
    phase === 'finish'
      ? 'The bytes transferred but the finish phase rejected the media or the parameters.'
      : phase === 'start'
        ? 'The start phase rejected the request before any bytes moved — check the Page id, the token and the pages_manage_posts permission.'
        : 'The transfer phase rejected the bytes.';
  return `Reels ${phase} phase rejected: ${message} ${where} ${spec} This server does not decode the file locally, so Meta's verdict is the only spec check.`;
}

/**
 * The ambiguous verdict WITHOUT a read instruction. The finish phase appends
 * its own, keyed on the requested `video_state` (see {@link reelVerifyToolFor}
 * and `withReelVideoId`), so the text and the surfaced `nextTool` can never
 * name two different reads.
 */
export const REEL_AMBIGUOUS_BASE_TEXT =
  'The Reels write may or may not have landed and Graph offers no idempotency key, so it is NEVER retried automatically. Verify before acting: a Reel does NOT appear on /feed, /posts or /published_posts (facebook_list_posts), so a feed listing will look empty even on success.';

/**
 * A lost response on the start or transfer POST. Core stamps every such write
 * `ambiguous` because it cannot know what the POST does, but here we do: start
 * only reserves an upload session and a rupload chunk only stores bytes, so no
 * Reel can be live and no listing can show the outcome. Telling the caller the
 * Reel "may have landed" and to verify on `/video_reels` sends them to a read
 * that is always empty and withholds the one safe move — re-running the
 * publish, which reserves a fresh `video_id`.
 */
function preFinishAmbiguousText(phase: ReelPhase, message: string): string {
  const what =
    phase === 'start'
      ? 'the start POST only reserves an upload session, so at worst an unreturned video_id was reserved and left unfinished'
      : 'a chunk POST only stores bytes in an upload session that was never finished';
  return `The Reels ${phase} request lost its response (${message}). Nothing was published: only the finish phase publishes a Reel, and ${what}. There is nothing to verify on /video_reels or any other listing, so the generic "verify first" advice does not apply here. Re-running the publish is safe — it reserves a fresh video_id and re-uploads.`;
}

/**
 * The read that can show whether a finish with this `video_state` landed.
 *
 *   * `PUBLISHED` — `facebook_list_reels` (the `/video_reels` edge, the only
 *     listing a published Reel is on).
 *   * `DRAFT` / `SCHEDULED` — whether such a Reel is listed on `/video_reels`
 *     is unverified (see the lifecycle notes), so an empty listing proves
 *     nothing. The finish error carries the reserved `video_id`, which
 *     `facebook_get_video_status` reads directly (`GET /{video-id}?fields=status`).
 *
 * Start and transfer name none: start only reserves an id no listing shows, and
 * a rupload chunk is offset-idempotent, never an ambiguous write.
 */
export function reelVerifyToolFor(videoState: ReelVideoState): string {
  return videoState === 'PUBLISHED' ? 'facebook_list_reels' : 'facebook_get_video_status';
}

function abortedFinish(): ReelFailure {
  return {
    kind: 'ambiguous',
    phase: 'finish',
    category: 'ambiguous',
    retryable: false,
    operatorText: `${REEL_AMBIGUOUS_BASE_TEXT} (phase: finish; the finish request was aborted by the caller after it may have reached Graph)`,
    verified: true,
  };
}

/**
 * Map any thrown value to a Reels-level verdict. Pure and idempotent: passing a
 * {@link ReelPublishError} back in returns the verdict it already carries.
 */
export function classifyReelFailure(err: unknown, phase: ReelPhase): ReelFailure {
  if (err instanceof ReelPublishError) return err.reel;

  if (!(err instanceof GraphApiError)) {
    // The transport rethrows the CALLER's abort untouched (it is the one fault
    // core does not classify), so it reaches here as a plain non-Graph throw.
    // In the finish phase that is not "nothing happened": the finish POST is
    // the write that publishes, and cancelling a request already on the wire
    // loses the response, not the write. Same verdict as a 5xx or a timeout on
    // this POST (C2): ambiguous, never retried, verify on the read edge. A
    // `passthrough` here would be journaled as a clean failure and invite a
    // re-run that publishes a second Reel. Start and transfer keep the
    // passthrough: nothing is published before finish.
    if (phase === 'finish' && isAbortError(err)) return abortedFinish();
    return {
      kind: 'passthrough',
      phase,
      category: 'unknown',
      retryable: false,
      operatorText: `Reels ${phase} phase failed with a non-Graph error: ${messageOf(err)}`,
      verified: false,
    };
  }

  const action = err.action;

  // 1. Quota first — it is the one verdict a generic category would hide.
  if (isReelQuotaError(err)) {
    const row = matchQuotaSignature(err.code, err.subcode);
    // Core's throttle rows stamp a generic 60 s default into `retryAfterMs`
    // when the envelope carries no ETA, and the documented throttle cap families
    // (4, 32, 80000-80099) are such rows (368 is a policy row and carries no
    // default, so it arrives here as "no ETA" already). That figure is core's guess, not Graph's
    // estimate: echoing it as "Graph estimates about 1 minute" for a rolling 24 h
    // cap sends the operator back 1439 minutes early. The error does not carry
    // the raw envelope ETA, so an exact match on the default is read as "no ETA";
    // a genuine 1-minute ETA then falls back to the 24 h upper bound, which is
    // still a true statement ("at most"), whereas the opposite mistake is not.
    const fromGraph =
      action?.retryAfterMs === DEFAULT_THROTTLE_RETRY_AFTER_MS
        ? undefined
        : action?.retryAfterMs;
    const retryAfterMs = fromGraph ?? REEL_QUOTA_DEFAULT_RESET_MS;
    return {
      kind: 'quota',
      phase,
      // `ErrorCategory` has no `quota` member and is frozen; `rate_limit` is its
      // nearest legal value. `reel.kind` carries the precise verdict.
      category: 'rate_limit',
      // Deliberately NOT retryable: a rolling-24h wait must never become an
      // in-process sleep. The operator (or the model) re-runs later.
      retryable: false,
      operatorText: quotaOperatorText(retryAfterMs, fromGraph === undefined),
      retryAfterMs,
      nextTool: action?.nextTool ?? 'facebook_usage',
      signatureId: row?.id ?? 'quota-message-only',
      // Verified only when a documented code family AND the message agree.
      verified: row?.verified === true,
    };
  }

  // 2. A desynced/expired upload session — core raises this as a validation-class
  //    error whose message asks for a restart.
  if (/restart the upload|upload session|outside chunk window/i.test(err.message)) {
    return {
      kind: 'session',
      phase,
      category: action?.category ?? 'validation',
      retryable: false,
      operatorText: REEL_SESSION_TEXT,
      verified: true,
    };
  }

  switch (action?.category) {
    case 'transient':
      return {
        kind: 'transient',
        phase,
        category: 'transient',
        retryable: true,
        operatorText: `Transport fault during the Reels ${phase} phase: ${err.message}. The ${phase} phase is safe to re-drive — a chunk POST is offset-idempotent.`,
        ...(action.retryAfterMs !== undefined
          ? { retryAfterMs: action.retryAfterMs }
          : {}),
        verified: true,
      };
    case 'ambiguous':
      if (phase !== 'finish') {
        // Unknown outcome, but of a write that publishes nothing: safe to re-run.
        return {
          kind: 'ambiguous',
          phase,
          category: 'ambiguous',
          retryable: true,
          operatorText: preFinishAmbiguousText(phase, err.message),
          verified: true,
        };
      }
      return {
        kind: 'ambiguous',
        phase,
        category: 'ambiguous',
        retryable: false,
        operatorText: `${REEL_AMBIGUOUS_BASE_TEXT} (phase: ${phase}; Graph said: ${err.message})`,
        ...(action.nextTool !== undefined ? { nextTool: action.nextTool } : {}),
        verified: true,
      };
    case 'validation':
    case 'not_found':
      return {
        kind: 'constraint',
        phase,
        category: action.category,
        retryable: false,
        operatorText: constraintText(phase, err.message),
        verified: true,
      };
    default:
      return {
        kind: 'passthrough',
        phase,
        category: action?.category ?? 'unknown',
        retryable: action?.retryable ?? false,
        operatorText:
          action?.operatorText ?? `Reels ${phase} phase failed: ${err.message}`,
        ...(action?.retryAfterMs !== undefined
          ? { retryAfterMs: action.retryAfterMs }
          : {}),
        ...(action?.nextTool !== undefined ? { nextTool: action.nextTool } : {}),
        verified: true,
      };
  }
}

/**
 * A Reels failure carrying its phase and its Reels-level verdict.
 *
 * Subclasses `GraphApiError` so the existing server-side error rendering keeps
 * working unchanged; the extra `reel` field is what lets the tool layer say
 * "quota exhausted, retry after …" instead of "publish failed". The base
 * constructor pins the prototype to `GraphApiError.prototype`, so the prototype
 * is re-pinned here — without that, `instanceof ReelPublishError` would be false.
 */
export class ReelPublishError extends GraphApiError {
  override readonly name = 'ReelPublishError';

  readonly reel: ReelFailure;

  constructor(message: string, init: GraphApiErrorInit & { readonly reel: ReelFailure }) {
    super(message, init);
    this.reel = init.reel;
    Object.setPrototypeOf(this, ReelPublishError.prototype);
  }
}

/** Type guard for {@link ReelPublishError}. */
export function isReelPublishError(err: unknown): err is ReelPublishError {
  return err instanceof ReelPublishError;
}

function actionFor(failure: ReelFailure): ErrorAction {
  return {
    category: failure.category,
    retryable: failure.retryable,
    operatorText: failure.operatorText,
    ...(failure.nextTool !== undefined ? { nextTool: failure.nextTool } : {}),
    ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
  };
}

/**
 * Wrap whatever a phase threw into a {@link ReelPublishError}, preserving the
 * original code/subcode/type/fbtrace id and keeping it as `cause`. Mapping, not
 * swallowing: nothing about Graph's answer is discarded.
 */
export function wrapReelError(
  err: unknown,
  phase: ReelPhase,
  label = 'Reels',
): ReelPublishError {
  if (err instanceof ReelPublishError) return err;
  const failure = classifyReelFailure(err, phase);
  const base = err instanceof GraphApiError ? err : undefined;
  return new ReelPublishError(`${label} ${phase} phase failed: ${messageOf(err)}`, {
    code: base?.code ?? 0,
    ...(base?.subcode !== undefined ? { subcode: base.subcode } : {}),
    ...(base?.type !== undefined ? { type: base.type } : {}),
    ...(base?.fbtraceId !== undefined ? { fbtraceId: base.fbtraceId } : {}),
    ...(base?.userTitle !== undefined ? { userTitle: base.userTitle } : {}),
    ...(base?.userMessage !== undefined ? { userMessage: base.userMessage } : {}),
    httpStatus: base?.httpStatus ?? 0,
    action: actionFor(failure),
    cause: err,
    reel: failure,
  });
}

/** Check after progress callbacks and before dispatch, while the outcome is known. */
export function requireActiveUpload(
  signal: AbortSignal | undefined,
  phase: ReelPhase,
): void {
  if (signal?.aborted !== true) return;
  throw localReelError(
    phase,
    'passthrough',
    'unknown',
    phase === 'transfer'
      ? 'Upload cancelled during transfer. No finish request was sent.'
      : `Upload cancelled before the ${phase} request. No finish request was sent.`,
  );
}

/**
 * The caller may cancel a request with an arbitrary reason. The transport
 * rethrows it without guaranteeing an AbortError. Keep an actual Graph
 * rejection, including a local pre-dispatch failure, when it has its own verdict.
 */
export function finishRequestError(
  err: unknown,
  signal: AbortSignal | undefined,
): ReelPublishError {
  if (
    signal?.aborted !== true ||
    (err instanceof GraphApiError && err !== signal.reason)
  ) {
    return wrapReelError(err, 'finish');
  }
  const reel = abortedFinish();
  return new ReelPublishError('Reels finish request aborted before confirmation.', {
    code: 0,
    httpStatus: 0,
    cause: err,
    action: actionFor(reel),
    reel,
  });
}

/** The host asked us to wait longer than a transfer can hold this call open. */
export function transferWaitError(retryAfterMs: number): ReelPublishError {
  const operatorText = `The upload host did not accept the full chunk. Wait at least ${String(Math.ceil(retryAfterMs / 1000))} seconds before retrying the transfer.`;
  const reel: ReelFailure = {
    kind: 'transient',
    phase: 'transfer',
    category: 'transient',
    retryable: true,
    operatorText,
    retryAfterMs,
    verified: true,
  };
  return new ReelPublishError(operatorText, {
    code: 0,
    httpStatus: 0,
    action: actionFor(reel),
    reel,
  });
}

/** Build a locally raised (no Graph round trip) Reels failure. */
export function localReelError(
  phase: ReelPhase,
  kind: ReelFailureKind,
  category: ErrorCategory,
  message: string,
): ReelPublishError {
  const failure: ReelFailure = {
    kind,
    phase,
    category,
    retryable: false,
    operatorText: message,
    verified: true,
  };
  return new ReelPublishError(message, {
    code: 0,
    httpStatus: 0,
    action: actionFor(failure),
    reel: failure,
  });
}

/**
 * Re-raise a finish-phase failure naming the `video_id` it concerns.
 *
 * By the finish phase a `video_id` is reserved and every byte is on Meta's side,
 * and that id is the only direct handle on the Reel. An `ambiguous` finish tells
 * the operator to verify before acting; without the id they are left scanning
 * the Page's whole Reels edge for a video they cannot identify. The Graph
 * envelope (code, subcode, type, trace id, status, cause) is carried over.
 */
export function withReelVideoId(
  err: ReelPublishError,
  videoId: string,
  verifyTool: string,
): ReelPublishError {
  if (err.reel.videoId !== undefined) return err;
  const ambiguous = err.reel.kind === 'ambiguous';
  const handle = !ambiguous
    ? `The upload reserved video_id ${videoId} (all bytes transferred); read GET /${videoId}?fields=status to inspect it.`
    : verifyTool === 'facebook_list_reels'
      ? `This Reel is video_id ${videoId}: verify via facebook_list_reels (GET /{page-id}/video_reels; an item with id ${videoId} means it was published) before doing anything else. facebook_get_video_status (GET /${videoId}?fields=status) then reads its processing state.`
      : `This Reel is video_id ${videoId}: verify via facebook_get_video_status with video_id ${videoId} (GET /${videoId}?fields=status) before doing anything else. Whether a DRAFT or SCHEDULED Reel is listed on facebook_list_reels (/video_reels) is unverified, so an empty listing is not proof the write was lost.`;
  const reel: ReelFailure = {
    ...err.reel,
    operatorText: `${err.reel.operatorText} ${handle}`,
    // Only the ambiguous verdict asks for verification; the other kinds keep
    // whatever next step they already carried.
    ...(ambiguous ? { nextTool: verifyTool } : {}),
    videoId,
  };
  return new ReelPublishError(`${err.message} (video_id ${videoId})`, {
    code: err.code,
    ...(err.subcode !== undefined ? { subcode: err.subcode } : {}),
    ...(err.type !== undefined ? { type: err.type } : {}),
    ...(err.fbtraceId !== undefined ? { fbtraceId: err.fbtraceId } : {}),
    httpStatus: err.httpStatus,
    action: actionFor(reel),
    ...(err.userTitle !== undefined ? { userTitle: err.userTitle } : {}),
    ...(err.userMessage !== undefined ? { userMessage: err.userMessage } : {}),
    ...(err.cause !== undefined ? { cause: err.cause } : {}),
    reel,
  });
}
