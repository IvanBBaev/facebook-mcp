// Photo publishing flows for a Facebook Page (task V04, `api` layer).
//
// Two flows live here, both riding an INJECTED `FbRequestFn` (no ambient state,
// no module-level singletons, no AsyncLocalStorage — C14):
//
//   * SINGLE photo  — `uploadPhoto` POSTs one photo to `/{page-id}/photos` with a
//     caption and `published:true`, which creates the Page post in one call.
//   * MULTI photo   — `uploadUnpublishedPhotos` POSTs each photo to
//     `/{page-id}/photos` with `published:false`, collecting the unpublished
//     photo IDs. The caller (the `posts` tool package, V03) then references those
//     IDs as `attached_media` on a follow-up `/{page-id}/feed` call. The feed
//     call deliberately does NOT live here: this module owns media, not posts.
//
// Design decisions (justified against the corpus):
//
//   * ORPHAN DISCIPLINE (CC-MEDIA-5 / CC-MEDIA-10). Unpublished children created
//     before a mid-flight failure are invisible on the Page but still consume the
//     Page's photo library, so they are orphans. Three mitigations, in order:
//       1. every source is validated LOCALLY before the first byte is uploaded,
//          so a bad URL or an unreadable file can never orphan anything;
//       2. on a mid-flight failure the already-created children are deleted
//          best-effort (`DELETE /{photo-id}`);
//       3. whatever could not be deleted is ALWAYS reported by ID, on the thrown
//          {@link MultiPhotoUploadError}, so the operator can remove it by hand.
//     A cleanup failure never masks the original error: the original rides as
//     `cause` and its message leads the thrown message.
//   * CLEANUP IS NOT ABORTABLE BY THE CALLER'S SIGNAL. If the upload failed
//     *because* the call was cancelled, reusing that signal for the DELETEs would
//     turn every child into an orphan. Cleanup therefore runs without the
//     caller's signal, bounded instead by its own per-request timeout.
//   * WHERE THE BYTES COME FROM is not decided here. The local-path containment
//     (C11 / CC-MEDIA-5), the `https:`-only URL check (CC-MEDIA-4) and the
//     content-type hint (C10) live in `media-source.ts`, shared by every lane that
//     takes media; this module re-exports them so importers keep this path (C07).
//   * EXTRA PARAMS CANNOT BYPASS THOSE CHECKS. The pass-through `extraParams` bag
//     cannot hand Meta a fetch target that skipped them:
//     the params this module owns — `url`/`source`, `published`, `access_token`,
//     `appsecret_proof`, `attached_media` — are refused here
//     ({@link RESERVED_PHOTO_PARAMS}), before any byte is uploaded.
//
// Layer rules: `api` may import only from `core`. No zod, no `defineTool`, no
// result shaping — those belong to the `tools` layer (V03), which consumes the
// signatures below.

import {
  DEFAULT_VERIFY_TOOL,
  GraphApiError,
  ambiguousWriteAction,
} from '../core/index.js';
import type {
  FbRequestFn,
  FbResponse,
  JsonRequest,
  Logger,
  MultipartRequest,
  ParamValue,
} from '../core/index.js';

import {
  MediaSourceError,
  errorMessage,
  preparePhotoSource,
  preparePhotoSources,
  readResolvedLocalPhoto,
} from './media-source.js';
import type {
  LocalMediaOptions,
  PhotoSource,
  PreparedPhotoSource,
} from './media-source.js';

// Facade (C07, ARC-01): the shared media-source guards live in
// `media-source.ts`; importers keep using this path.
export {
  ALLOWED_REMOTE_SCHEME,
  DEFAULT_MAX_LOCAL_BYTES,
  FALLBACK_CONTENT_TYPE,
  MediaSourceError,
  detectPhotoContentType,
  digestLocalMedia,
  multipartFilename,
  preparePhotoSource,
  preparePhotoSources,
  readLocalPhoto,
  resolveLocalMediaPath,
  resolveRemoteMediaUrl,
  sha256Hex,
} from './media-source.js';
export type {
  LocalMediaDigest,
  LocalMediaOptions,
  LocalPhotoBytes,
  MediaSourceErrorReason,
  PhotoSource,
  PreparedPhotoSource,
  ResolvedLocalMedia,
} from './media-source.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The Page edge that accepts a photo upload. */
export const PHOTOS_EDGE = 'photos';

/** The multipart field name Graph reads the raw photo bytes from. */
export const PHOTO_BYTES_FIELD = 'source';

/**
 * Per-request timeout for a best-effort orphan DELETE. Bounded independently of
 * the upload so cleanup cannot hang a shutdown path.
 */
export const DEFAULT_CLEANUP_TIMEOUT_MS = 10_000;

/** The read that lists a Page's scheduled posts (verify target for a scheduled photo). */
const SCHEDULED_VERIFY_TOOL = 'facebook_list_scheduled_posts';

/**
 * Graph params a caller may NOT smuggle in through `extraParams` (compared
 * case-insensitively):
 *
 *   * `url` / `source` ARE the media. Accepting them would let a caller hand
 *     Meta a fetch target that never passed {@link resolveRemoteMediaUrl}, which
 *     is exactly the `http:`/`file:`/`data:` hole the scheme allowlist closes
 *     (CC-MEDIA-4). It matters most on the multipart path, where an unvalidated
 *     `url` field would ride alongside the file bytes.
 *   * `published` is owned by the flow — the multi-photo flow depends on its
 *     children staying unpublished.
 *   * `attached_media` belongs to the follow-up `/feed` call, not to `/photos`.
 *   * `access_token` / `appsecret_proof` are credentials owned by the HTTP
 *     client and the per-Page resolver (C1/C3); a caller-supplied one would act
 *     as somebody else.
 *   * `alt_text_custom` is set from `altText`; a second copy in `extraParams`
 *     would make the wire value depend on spread order.
 */
export const RESERVED_PHOTO_PARAMS: readonly string[] = [
  'url',
  'source',
  'published',
  'attached_media',
  'access_token',
  'appsecret_proof',
  'alt_text_custom',
];

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** One child photo that survived the best-effort cleanup and is still on the Page. */
export interface OrphanCleanupFailure {
  readonly id: string;
  /** Why the DELETE did not succeed (already redacted upstream by the client). */
  readonly message: string;
}

/**
 * Outcome of a best-effort orphan cleanup pass. `orphans` is the operator-facing
 * part of the contract: those IDs are still on the Page and must be deleted by
 * hand (CC-MEDIA-10).
 */
export interface OrphanCleanupReport {
  /** Child photo IDs confirmed deleted. */
  readonly deleted: readonly string[];
  /** Child photo IDs that could NOT be deleted — report these to the operator. */
  readonly orphans: readonly string[];
  /** One failure per entry in `orphans`, same order. */
  readonly failures: readonly OrphanCleanupFailure[];
  /**
   * Uploads whose OUTCOME is unknown (C2 ambiguous: a 5xx, a lost response, a
   * 2xx without a photo id, a cancellation mid-request). Such a child may exist
   * as an unpublished photo whose id was never returned, so it could not be
   * cleaned up and cannot be named by id — the operator must check the Page's
   * photo library. Absent when every failed upload was a clean refusal.
   */
  readonly unconfirmedUploads?: readonly UnconfirmedPhotoUpload[];
}

/** One upload that may or may not have created an unpublished photo. */
export interface UnconfirmedPhotoUpload {
  /** Zero-based index (into the caller's `sources`) of the upload. */
  readonly index: number;
  /** Why its outcome is unknown (the upload error's message). */
  readonly message: string;
}

/**
 * A report for "nothing to clean up". Deep-frozen because it is a shared
 * singleton returned to callers — a mutation would poison every later caller.
 */
export const EMPTY_ORPHAN_REPORT: OrphanCleanupReport = Object.freeze({
  deleted: Object.freeze<string[]>([]),
  orphans: Object.freeze<string[]>([]),
  failures: Object.freeze<OrphanCleanupFailure[]>([]),
});

/**
 * A multi-photo upload that failed partway. Carries the index that failed, the
 * cleanup outcome for the children created before it, and the ORIGINAL error as
 * `cause` — a cleanup failure must never mask why the upload failed
 * (CC-MEDIA-10). The message leads with the original failure and, when cleanup
 * left something behind, names the orphan IDs.
 */
export class MultiPhotoUploadError extends Error {
  override readonly name = 'MultiPhotoUploadError';
  /** Zero-based index (into the caller's `sources`) of the upload that failed. */
  readonly failedIndex: number;
  /** How many sources the caller submitted. */
  readonly total: number;
  readonly cleanup: OrphanCleanupReport;

  constructor(opts: {
    readonly failedIndex: number;
    readonly total: number;
    readonly cleanup: OrphanCleanupReport;
    readonly cause: unknown;
  }) {
    const original = errorMessage(opts.cause);
    const orphanNote = describeOrphans(opts.cleanup);
    super(
      `photo ${String(opts.failedIndex + 1)} of ${String(opts.total)} failed to upload: ` +
        `${original}${orphanNote !== undefined ? ` ${orphanNote}` : ''}`,
      { cause: opts.cause },
    );
    this.failedIndex = opts.failedIndex;
    this.total = opts.total;
    this.cleanup = opts.cleanup;
    Object.setPrototypeOf(this, MultiPhotoUploadError.prototype);
  }
}

/**
 * The operator-facing sentence for a cleanup report, or `undefined` when nothing
 * was left behind. Exported so the tool layer can add it verbatim to a result's
 * warnings without re-deriving the wording.
 */
export function describeOrphans(report: OrphanCleanupReport): string | undefined {
  const parts: string[] = [];
  if (report.orphans.length > 0) {
    parts.push(
      `${String(report.orphans.length)} unpublished photo(s) could NOT be cleaned up and ` +
        `remain in the Page's photo library — delete them manually ` +
        `(DELETE /{photo-id}): ${report.orphans.join(', ')}.`,
    );
  }
  const unconfirmed = report.unconfirmedUploads ?? [];
  if (unconfirmed.length > 0) {
    const which = unconfirmed.map((u) => `photo ${String(u.index + 1)}`).join(', ');
    parts.push(
      `The upload of ${which} has an UNKNOWN outcome, so it may exist as an unpublished ` +
        'photo whose id was never returned and which could not be cleaned up — check the ' +
        "Page's photo library and delete it by hand if it is there.",
    );
  }
  return parts.length > 0 ? parts.join(' ') : undefined;
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

/** Everything the photo flows need, passed explicitly (no module state). */
export interface MediaPhotoDeps extends LocalMediaOptions {
  readonly fbRequest: FbRequestFn;
  /** Optional; used only to record best-effort cleanup outcomes. */
  readonly logger?: Logger;
}

// ---------------------------------------------------------------------------
// Reserved extra params
// ---------------------------------------------------------------------------

/**
 * Refuse an `extraParams` bag that tries to set a param this module owns
 * ({@link RESERVED_PHOTO_PARAMS}). Called by both public flows BEFORE any source
 * is prepared, so a bad param can never leave an unpublished child behind.
 * Exported so the tools layer can run the same check while building a plan-mode
 * preview.
 *
 * @throws MediaSourceError (`reserved_param`) naming the offending key.
 */
export function assertNoReservedPhotoParams(
  extraParams?: Readonly<Record<string, ParamValue>>,
): void {
  if (extraParams === undefined) return;
  for (const key of Object.keys(extraParams)) {
    if (!RESERVED_PHOTO_PARAMS.includes(key.toLowerCase())) continue;
    throw new MediaSourceError(
      'reserved_param',
      key,
      `refusing the extra Graph param "${key}": this module owns it. The media source ` +
        '(url/source), the published flag and the request credentials are set from the ' +
        'validated request, never from caller-supplied extra params.',
    );
  }
}

/** The path/URL a prepared source came from, for error messages. */
function describeSource(prepared: PreparedPhotoSource): string {
  return prepared.kind === 'url' ? prepared.url : prepared.file.path;
}

// ---------------------------------------------------------------------------
// Single photo upload
// ---------------------------------------------------------------------------

/**
 * Where a single photo lands: the Page's own `/{page-id}/photos` edge (Graph
 * files it in the Timeline Photos album) or a named album's `/{album-id}/photos`
 * edge. The deprecated `aid` param on the Page edge is never used.
 */
export type PhotoTargetEdge =
  { readonly kind: 'page' } | { readonly kind: 'album'; readonly albumId: string };

/** One `POST /{page-id}/photos` (or `/{album-id}/photos`) call. */
export interface PhotoUploadRequest {
  readonly pageId: string;
  readonly source: PhotoSource;
  /** The edge to post to; defaults to the Page's `photos` edge. */
  readonly targetEdge?: PhotoTargetEdge;
  /** Photo caption. For a multi-photo post the CAPTION belongs on the feed post. */
  readonly caption?: string;
  /** Screen-reader description of the image; sent as `alt_text_custom`. */
  readonly altText?: string;
  /**
   * `true` (default) publishes the photo as a Page post immediately. `false`
   * creates an unpublished child to reference from `attached_media` on a
   * subsequent `/{page-id}/feed` call.
   */
  readonly published?: boolean;
  /** The resolved Page token; always pass it explicitly (C1). */
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /**
   * Extra Graph params passed through verbatim (e.g. `scheduled_publish_time`,
   * `place`, `no_story`, `targeting`). The CALLER owns their validation — this
   * module adds no policy of its own (C10).
   */
  readonly extraParams?: Readonly<Record<string, ParamValue>>;
}

/** What Graph returned for one uploaded photo. */
export interface UploadedPhoto {
  /** The photo (media) ID — the `media_fbid` for `attached_media`. */
  readonly id: string;
  /**
   * The created Page post ID, when Graph reported one: expected for a published
   * photo, never for an unpublished child. This is Graph's `post_id` passed
   * through, not derived — its absence on a published upload means the wire
   * did not say, not that no post was made.
   */
  readonly postId?: string;
}

interface RawPhotoResponse {
  readonly id?: unknown;
  readonly post_id?: unknown;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * A 2xx whose body carries no photo id: the upload may well have landed, but we
 * have no handle to it, so this is a C2 AMBIGUOUS write — never auto-retried,
 * verify first.
 *
 * When the same body DID name a `post_id`, that handle is passed on rather than
 * discarded: it is the one concrete thing Graph told us about the write, and a
 * message that only says "check the Page for a stray photo" would send the
 * operator searching the whole Page for a post whose id was already in hand.
 * The outcome stays ambiguous — a post id is not the photo id the caller asked
 * for — but the verification step becomes a direct lookup.
 */
function missingIdError(
  sourceLabel: string,
  status: number,
  reportedPostId: string | undefined,
  verifyTool: string | undefined,
): GraphApiError {
  const hint =
    reportedPostId !== undefined
      ? `Graph did report post id ${reportedPostId}, so inspect that post first.`
      : 'check the Page for a stray photo first.';
  return new GraphApiError(
    `the photo upload for "${sourceLabel}" returned no photo id, so its outcome is unknown — ` +
      `do NOT retry blindly; ${hint}`,
    {
      code: 0,
      httpStatus: status,
      action: ambiguousWriteAction({
        ...(verifyTool !== undefined ? { verifyTool } : {}),
        detail:
          reportedPostId !== undefined
            ? `photo upload response carried no id, only post id ${reportedPostId}`
            : 'photo upload response carried no id',
      }),
    },
  );
}

/**
 * The read that can show whether an ambiguous photo write landed. A published
 * photo becomes a Page post on the published listing; a scheduled one (Graph
 * requires `published:false` plus `scheduled_publish_time`) sits on the
 * scheduled queue; a draft or an unpublished carousel child is on no listing,
 * so the guidance stays neutral rather than name a read that can never show it.
 * The same holds for a published photo sent with `no_story`: Graph creates it
 * without a feed story, so the published listing can never show it either.
 */
function photoVerifyTool(
  published: boolean,
  extraParams: Readonly<Record<string, ParamValue>> | undefined,
): string | undefined {
  if (published) {
    const noStory = extraParams?.['no_story'];
    const suppressesStory =
      noStory === true || noStory === 1 || noStory === 'true' || noStory === '1';
    return suppressesStory ? undefined : DEFAULT_VERIFY_TOOL;
  }
  return extraParams?.['scheduled_publish_time'] !== undefined
    ? SCHEDULED_VERIFY_TOOL
    : undefined;
}

/** Merge the shared photo params; `undefined` values are dropped by the client. */
function photoParams(req: {
  readonly caption?: string;
  readonly altText?: string;
  readonly published: boolean;
  readonly extraParams?: Readonly<Record<string, ParamValue>>;
}): Record<string, ParamValue> {
  return {
    ...(req.extraParams ?? {}),
    ...(req.caption !== undefined ? { caption: req.caption } : {}),
    ...(req.altText !== undefined ? { alt_text_custom: req.altText } : {}),
    published: req.published,
  };
}

/** Multipart form fields are strings; drop undefined, stringify the rest. */
function toFields(params: Readonly<Record<string, ParamValue>>): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) fields[key] = String(value);
  }
  return fields;
}

/**
 * Everything one `/{page-id}/photos` call needs EXCEPT the source, which has
 * already been validated into a {@link PreparedPhotoSource}. Keeping `source`
 * out makes it impossible for the multi-photo flow to pass a placeholder just to
 * satisfy the type.
 */
type PreparedUploadOptions = Omit<PhotoUploadRequest, 'source'>;

/** Graph code for "missing or invalid image file" — on a `url` upload, the fetched bytes. */
const GRAPH_INVALID_IMAGE_CODE = 324;
/** A code-100 refusal that is about fetching the `url`, not about another argument. */
const URL_FETCH_REFUSAL =
  /\b(?:could ?n[o']t|cannot|unable to|failed to) (?:fetch|download|retrieve|read)\b/i;

/**
 * On a `url` upload Meta fetches the URL itself, so a 324 ("missing or invalid
 * image file") or a code-100 "could not fetch" refusal is about THAT URL — yet the
 * matrix leaves 324 unclassified and files 100 under a generic bad argument, so
 * neither tells the caller what to fix. Re-issue such a refusal with a
 * `validation` verdict naming the URL; the Graph code, message, trace id and
 * user-facing text are kept and the original rides as `cause`. Every other error
 * (including anything ambiguous) passes through untouched.
 */
function withUrlFetchVerdict(err: unknown, url: string): unknown {
  if (!(err instanceof GraphApiError)) return err;
  const aboutFetch =
    err.code === GRAPH_INVALID_IMAGE_CODE ||
    (err.code === 100 &&
      [err.message, err.userTitle, err.userMessage].some(
        (text) => text !== undefined && URL_FETCH_REFUSAL.test(text),
      ));
  if (!aboutFetch || err.action?.category === 'ambiguous') return err;
  return new GraphApiError(err.message, {
    code: err.code,
    ...(err.subcode !== undefined ? { subcode: err.subcode } : {}),
    ...(err.type !== undefined ? { type: err.type } : {}),
    ...(err.fbtraceId !== undefined ? { fbtraceId: err.fbtraceId } : {}),
    httpStatus: err.httpStatus,
    ...(err.userTitle !== undefined ? { userTitle: err.userTitle } : {}),
    ...(err.userMessage !== undefined ? { userMessage: err.userMessage } : {}),
    action: {
      category: 'validation',
      retryable: false,
      operatorText:
        `Facebook could not fetch a usable image from the URL "${url}" (Graph code ${err.code}) — ` +
        'nothing was published. Make sure the URL is publicly reachable without login or cookies ' +
        'and returns the image bytes (not an HTML page); retrying the same URL unchanged will fail again.',
    },
    cause: err,
  });
}

/** Upload one prepared source; shared by the single- and multi-photo flows. */
async function uploadPreparedPhoto(
  deps: MediaPhotoDeps,
  prepared: PreparedPhotoSource,
  req: PreparedUploadOptions,
): Promise<UploadedPhoto> {
  const published = req.published ?? true;
  const params = photoParams({
    ...(req.caption !== undefined ? { caption: req.caption } : {}),
    ...(req.altText !== undefined ? { altText: req.altText } : {}),
    published,
    ...(req.extraParams !== undefined ? { extraParams: req.extraParams } : {}),
  });
  const owner = req.targetEdge?.kind === 'album' ? req.targetEdge.albumId : req.pageId;
  const path = `/${owner}/${PHOTOS_EDGE}`;
  const verifyTool = photoVerifyTool(published, req.extraParams);

  let request: JsonRequest | MultipartRequest;
  if (prepared.kind === 'url') {
    // Meta fetches the URL; this process never does (CC-MEDIA-4). Params ride in
    // the form BODY, not the query string, so captions stay out of echoed URLs.
    request = {
      protocol: 'json',
      method: 'POST',
      host: 'graph',
      path,
      body: { ...params, url: prepared.url },
      ...(verifyTool !== undefined ? { verifyTool } : {}),
      ...(req.token !== undefined ? { token: req.token } : {}),
      ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
    };
  } else {
    const file = await readResolvedLocalPhoto(
      prepared.file,
      prepared.file.path,
      deps,
      prepared.sha256,
    );
    request = {
      protocol: 'multipart',
      method: 'POST',
      host: 'graph',
      path,
      fields: toFields(params),
      files: [
        {
          name: PHOTO_BYTES_FIELD,
          data: file.data,
          filename: file.filename,
          contentType: file.contentType,
        },
      ],
      ...(verifyTool !== undefined ? { verifyTool } : {}),
      ...(req.token !== undefined ? { token: req.token } : {}),
      ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
    };
  }

  let res: FbResponse<RawPhotoResponse>;
  try {
    res = await deps.fbRequest<RawPhotoResponse>(request);
  } catch (err) {
    throw prepared.kind === 'url' ? withUrlFetchVerdict(err, prepared.url) : err;
  }
  const id = asNonEmptyString(res.data?.id);
  const postId = asNonEmptyString(res.data?.post_id);
  if (id === undefined) {
    throw missingIdError(describeSource(prepared), res.status, postId, verifyTool);
  }
  return { id, ...(postId !== undefined ? { postId } : {}) };
}

/**
 * Upload ONE photo to `/{page-id}/photos`. With the default `published:true`
 * Graph both creates the photo and publishes it as a Page post, and normally
 * reports that post as `postId`. Only the photo `id` is guaranteed here: a 2xx
 * that names the photo but no post is still returned as a success WITHOUT
 * `postId`, because the photo did land and its id is the handle the caller
 * needs — whether a missing post id is acceptable is the caller's call (the
 * tools layer tells the operator to verify). Requires `pages_manage_posts` on
 * a Page token.
 *
 * @throws MediaSourceError when the source or an extra param fails local
 *   validation (nothing is sent on that path).
 * @throws GraphApiError propagated from the client, unchanged — plus the C2
 *   ambiguous error of {@link missingIdError} when a 2xx carries no photo id.
 */
export async function uploadPhoto(
  deps: MediaPhotoDeps,
  req: PhotoUploadRequest,
): Promise<UploadedPhoto> {
  assertNoReservedPhotoParams(req.extraParams);
  const prepared = await preparePhotoSource(req.source, deps);
  return uploadPreparedPhoto(deps, prepared, req);
}

// ---------------------------------------------------------------------------
// Orphan cleanup (CC-MEDIA-10)
// ---------------------------------------------------------------------------

/** Options for a best-effort cleanup pass. */
export interface CleanupOptions {
  readonly token?: string;
  /** Per-DELETE timeout; defaults to {@link DEFAULT_CLEANUP_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /**
   * Deliberately separate from the upload's signal: cleanup after a CANCELLED
   * upload must still run, so the caller opts in rather than inheriting an
   * already-aborted signal.
   */
  readonly signal?: AbortSignal;
}

interface RawDeleteResponse {
  readonly success?: unknown;
}

/**
 * Did Graph CONFIRM the delete? `fbRequest` casts the parsed body to the
 * declared type without validating it, so `success` is whatever the wire sent:
 * a bodiless 2xx parses as `undefined`, and a refusal can arrive as the string
 * `"false"`, as `0` or as `null` just as readily as a boolean `false`.
 * Only an explicit `true` — or no flag at all, since the transport has already
 * turned an error payload into a throw — counts as confirmation. Anything else
 * present is Facebook declining, and a declined delete is an orphan
 * (CC-MEDIA-10), not a success.
 */
function confirmsDelete(body: unknown): boolean {
  // A bodiless 2xx, or Graph's bare-boolean answer `true`, confirms. Any other
  // bare value (`false`, `"false"`, `null`, a number) is present and is not a
  // confirmation, so the photo is reported as surviving.
  if (body === undefined || body === true) return true;
  if (typeof body !== 'object' || body === null) return false;
  const flag: unknown = (body as Record<string, unknown>).success;
  return flag === undefined || flag === true;
}

/** The part of a non-confirming DELETE body worth quoting to the operator. */
function describeDeleteBody(body: unknown): string {
  if (typeof body === 'object' && body !== null) {
    return `success: ${String(JSON.stringify((body as RawDeleteResponse).success))}`;
  }
  return `body: ${String(JSON.stringify(body))}`;
}

/**
 * Delete unpublished child photos, best effort and NEVER throwing. Every ID is
 * attempted (a failure does not stop the pass) and whatever survives is returned
 * in `orphans` so the caller can tell the operator exactly what to remove
 * (CC-MEDIA-10). Exported because the follow-up `/feed` call lives in the tools
 * layer: if THAT fails, its children are orphans too and this is how they are
 * cleaned up.
 */
export async function cleanupUnpublishedPhotos(
  deps: MediaPhotoDeps,
  ids: readonly string[],
  opts: CleanupOptions = {},
): Promise<OrphanCleanupReport> {
  if (ids.length === 0) return EMPTY_ORPHAN_REPORT;

  const deleted: string[] = [];
  const orphans: string[] = [];
  const failures: OrphanCleanupFailure[] = [];

  for (const id of ids) {
    try {
      const res = await deps.fbRequest<unknown>({
        protocol: 'json',
        method: 'DELETE',
        host: 'graph',
        path: `/${id}`,
        ...(opts.token !== undefined ? { token: opts.token } : {}),
        timeoutMs: opts.timeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS,
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      });
      // Graph answers `{success:true}`; anything else present means it survived.
      if (!confirmsDelete(res.data)) {
        orphans.push(id);
        failures.push({
          id,
          message: `Graph did not confirm the delete (${describeDeleteBody(res.data)})`,
        });
        continue;
      }
      deleted.push(id);
    } catch (err) {
      orphans.push(id);
      failures.push({ id, message: errorMessage(err) });
    }
  }

  const report: OrphanCleanupReport = { deleted, orphans, failures };
  if (orphans.length > 0) {
    deps.logger?.warn('media-photos.cleanup incomplete', {
      deleted: deleted.length,
      orphans,
    });
  } else {
    deps.logger?.debug('media-photos.cleanup complete', { deleted: deleted.length });
  }
  return report;
}

/**
 * {@link cleanupUnpublishedPhotos} that provably cannot throw. The pass already
 * swallows per-DELETE failures, but the surrounding bookkeeping (an injected
 * logger, a future addition) must never be able to replace the ORIGINAL upload
 * error with a cleanup error (CC-MEDIA-10). If the pass itself blows up we
 * degrade to "assume nothing was deleted", which over-reports rather than
 * under-reports: the operator is pointed at IDs that may already be gone,
 * instead of silently keeping real orphans.
 */
async function cleanupNeverThrows(
  deps: MediaPhotoDeps,
  ids: readonly string[],
  opts: CleanupOptions,
): Promise<OrphanCleanupReport> {
  try {
    return await cleanupUnpublishedPhotos(deps, ids, opts);
  } catch (err) {
    const message = `cleanup pass failed: ${errorMessage(err)}`;
    return {
      deleted: [],
      orphans: [...ids],
      failures: ids.map((id) => ({ id, message })),
    };
  }
}

// ---------------------------------------------------------------------------
// Multi-photo upload — unpublished children for /feed attached_media
// ---------------------------------------------------------------------------

/** One unpublished photo child, with its position in the caller's source list. */
export interface UnpublishedPhotoChild {
  /** The photo ID to use as `media_fbid`. */
  readonly id: string;
  /** Zero-based index of the source that produced it (ordering is preserved). */
  readonly index: number;
}

/** A multi-photo upload pass. */
export interface UnpublishedPhotosRequest {
  readonly pageId: string;
  /** At least one source; uploaded sequentially so ordering is deterministic. */
  readonly sources: readonly PhotoSource[];
  /** Alt text per source, by index; a missing entry uploads that photo without one. */
  readonly altTexts?: readonly (string | undefined)[];
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Per-DELETE timeout for the failure path; see {@link DEFAULT_CLEANUP_TIMEOUT_MS}. */
  readonly cleanupTimeoutMs?: number;
  /** Called after each successful child upload (progress reporting, CC-MCP-1). */
  readonly onProgress?: (done: number, total: number) => void;
  /** Extra Graph params applied to every child photo. */
  readonly extraParams?: Readonly<Record<string, ParamValue>>;
}

/** The child IDs plus the ready-made `attached_media` params for `/feed` (V03). */
export interface UnpublishedPhotosResult {
  /** Children in source order. */
  readonly children: readonly UnpublishedPhotoChild[];
  /** `attachedMediaParams(children)`, precomputed for convenience. */
  readonly attachedMedia: Readonly<Record<string, string>>;
}

/**
 * Flatten children into the `attached_media[i]={"media_fbid":"…"}` params a
 * `POST /{page-id}/feed` expects, in `children` order. Form-encoded indexed
 * params are used (rather than one JSON array) because that is the shape the
 * form/query protocol carries natively.
 */
export function attachedMediaParams(
  children: readonly UnpublishedPhotoChild[],
): Record<string, string> {
  const params: Record<string, string> = {};
  children.forEach((child, i) => {
    params[`attached_media[${String(i)}]`] = JSON.stringify({ media_fbid: child.id });
  });
  return params;
}

/**
 * Feed the progress sink, defensively. A sink is ADVISORY: the tools layer
 * bridges it onto an MCP `progressToken` notification (CC-MCP-1), and that
 * notification can fail on a closing transport. A throwing sink must never fail
 * an upload whose children Meta has already accepted — the caller's catch would
 * delete every one of them and then blame the child that in fact succeeded — so
 * the throw is contained, and logged rather than silently dropped.
 *
 * The log call is contained in turn for the same reason `cleanupNeverThrows`
 * contains its own: bookkeeping must never become the reported upload failure
 * (CC-MEDIA-10).
 */
function reportPhotoProgress(
  deps: MediaPhotoDeps,
  onProgress: ((done: number, total: number) => void) | undefined,
  done: number,
  total: number,
): void {
  if (onProgress === undefined) return;
  try {
    onProgress(done, total);
  } catch (err) {
    try {
      deps.logger?.warn('progress sink threw — the upload continues', {
        done,
        total,
        error: errorMessage(err),
      });
    } catch {
      // The logger itself is broken; there is nothing left to report with.
    }
  }
}

/**
 * Could this failed upload have created a photo anyway? A local refusal
 * ({@link MediaSourceError}) never reached the wire, and a classified Graph
 * refusal means Graph answered "no". Everything else — the C2 `ambiguous`
 * category (5xx, lost response, 2xx without an id) or an unclassified fault such
 * as a cancellation mid-request — may have landed (CC-MEDIA-10).
 */
function uploadMayHaveLanded(err: unknown): boolean {
  if (err instanceof MediaSourceError) return false;
  if (err instanceof GraphApiError) return err.action?.category === 'ambiguous';
  return true;
}

/**
 * Upload N photos as UNPUBLISHED children and hand back their IDs for a
 * follow-up `/{page-id}/feed` call with `attached_media` (the feed call belongs
 * to the tools layer, V03).
 *
 * Failure semantics (CC-MEDIA-10):
 *   * every source is validated locally FIRST, so a locally detectable mistake
 *     throws a {@link MediaSourceError} having created nothing;
 *   * if an upload fails after others succeeded, the successful children are
 *     deleted best-effort WITHOUT the caller's (possibly aborted) signal, and a
 *     {@link MultiPhotoUploadError} is thrown carrying the original error as
 *     `cause` plus the cleanup report — including any orphan IDs cleanup could
 *     not remove.
 *
 * The caller remains responsible for cleaning up on ITS own failure (a rejected
 * `/feed` call) via {@link cleanupUnpublishedPhotos}.
 */
export async function uploadUnpublishedPhotos(
  deps: MediaPhotoDeps,
  req: UnpublishedPhotosRequest,
): Promise<UnpublishedPhotosResult> {
  const total = req.sources.length;
  if (total === 0) {
    throw new Error('uploadUnpublishedPhotos: `sources` must contain at least one photo');
  }

  // Phase 1 — pure local validation. Nothing exists remotely yet, so a rejection
  // here cannot orphan anything.
  assertNoReservedPhotoParams(req.extraParams);
  const prepared = await preparePhotoSources(req.sources, deps);

  // Phase 2 — sequential uploads, tracking what must be cleaned up on failure.
  const children: UnpublishedPhotoChild[] = [];
  for (const [index, source] of prepared.entries()) {
    const altText = req.altTexts?.[index];
    try {
      const uploaded = await uploadPreparedPhoto(deps, source, {
        pageId: req.pageId,
        published: false,
        ...(altText !== undefined ? { altText } : {}),
        ...(req.token !== undefined ? { token: req.token } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
        ...(req.extraParams !== undefined ? { extraParams: req.extraParams } : {}),
      });
      children.push({ id: uploaded.id, index });
      reportPhotoProgress(deps, req.onProgress, children.length, total);
    } catch (err) {
      // Best-effort cleanup WITHOUT req.signal: if the failure was a cancellation,
      // reusing that signal would abort every DELETE and orphan every child.
      const cleanup = await cleanupNeverThrows(
        deps,
        children.map((child) => child.id),
        {
          ...(req.token !== undefined ? { token: req.token } : {}),
          ...(req.cleanupTimeoutMs !== undefined
            ? { timeoutMs: req.cleanupTimeoutMs }
            : {}),
        },
      );
      const report: OrphanCleanupReport = uploadMayHaveLanded(err)
        ? { ...cleanup, unconfirmedUploads: [{ index, message: errorMessage(err) }] }
        : cleanup;
      throw new MultiPhotoUploadError({
        failedIndex: index,
        total,
        cleanup: report,
        cause: err,
      });
    }
  }

  return { children, attachedMedia: attachedMediaParams(children) };
}
