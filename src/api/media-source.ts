// Shared media-source guards (C07, ARC-01, D-ARC-1): where media bytes come from
// and whether this server may use them. Every lane that accepts a local path or a
// remote URL (Page photos, stories, ad images, message and reply attachments)
// goes through this module. It is owned by no lane; `media-photos.ts` re-exports
// its public names, so existing importers keep using that path.
//
// Design decisions (justified against the corpus):
//
//   * LOCAL FILES ARE OFF BY DEFAULT (C11). A local path is readable only when
//     `mediaDir` (`FB_MEDIA_DIR`) is configured AND the file's REALPATH is
//     contained in the realpath of `mediaDir`, compared on a path-separator
//     boundary so a sibling directory (`/media-evil`) can never pass as inside
//     `/media`. Symlinks are resolved before the comparison, so a link inside the
//     allowlisted directory cannot escape it (CC-MEDIA-5).
//   * REMOTE SOURCES ARE HANDED TO META, NEVER FETCHED HERE. A `url` source is
//     passed through as the `url` param and Meta fetches it; this process makes
//     no request to it. `https:` is the only accepted scheme — `http:`, `file:`,
//     `data:` and everything else are refused, so no caller can steer this code
//     path into reading a local resource or proxying a request (SSRF hardening,
//     CC-MEDIA-4).
//   * NO FORMAT VALIDATION (C10). Content type is a best-effort hint sniffed from
//     magic numbers (falling back to the extension, then to
//     `application/octet-stream`); Meta remains the source of truth on what it
//     accepts, and its error is surfaced with the filename attached.
//
// Layer rules: `api` may import only from `core`. No zod, no `defineTool`, no
// result shaping — those belong to the `tools` layer.

import { createHash } from 'node:crypto';
import { access, open, realpath, stat } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { basename, extname, isAbsolute, resolve as resolvePath, sep } from 'node:path';

import { errorMessageOf } from '../core/index.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Local read ceiling, a MEMORY guard (the whole file is buffered for the
 * multipart body) — NOT a statement about Meta's limits, which are lower and
 * enforced by Meta (C10). Override per call via {@link LocalMediaOptions.maxBytes}.
 */
export const DEFAULT_MAX_LOCAL_BYTES = 25 * 1024 * 1024;

/** The only accepted remote scheme; everything else is refused. */
export const ALLOWED_REMOTE_SCHEME = 'https:';

/** Content type used when neither magic numbers nor the extension identify the bytes. */
export const FALLBACK_CONTENT_TYPE = 'application/octet-stream';

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

/**
 * Where one photo's bytes come from.
 *
 * * `local` — a path interpreted against `mediaDir`; relative paths resolve
 *   inside it. Requires `mediaDir` to be configured (C11).
 * * `url` — a public `https:` URL. META fetches it; this process never does.
 */
export type PhotoSource =
  | {
      readonly kind: 'local';
      readonly path: string;
      /**
       * The SHA-256 (lowercase hex) of the content a plan approved, from
       * {@link digestLocalMedia}. When set, the upload hashes the bytes it is
       * about to send and refuses with `file_changed` if they differ — a
       * same-size rewrite between preview and apply cannot slip through.
       */
      readonly sha256?: string;
    }
  | { readonly kind: 'url'; readonly url: string };

/** A local path that passed every containment and readability check. */
export interface ResolvedLocalMedia {
  /** The canonical realpath, proven to sit inside the realpath of `mediaDir`. */
  readonly path: string;
  /** Sanitized basename safe to use as a multipart filename. */
  readonly filename: string;
  /** File size in bytes at validation time (always > 0). */
  readonly bytes: number;
}

/** A local file plus its buffered bytes and best-effort content type. */
export interface LocalPhotoBytes extends ResolvedLocalMedia {
  readonly data: Uint8Array;
  readonly contentType: string;
}

/**
 * A source whose local validation already succeeded: the URL is scheme-checked
 * and normalized, or the path is resolved, contained and stat'ed. Producing this
 * performs NO network I/O and reads no file bytes, so it is safe to build in a
 * plan-mode (dry-run) preview.
 */
export type PreparedPhotoSource =
  | { readonly kind: 'url'; readonly url: string }
  | {
      readonly kind: 'local';
      readonly file: ResolvedLocalMedia;
      /** The bound content hash carried over from the {@link PhotoSource}. */
      readonly sha256?: string;
    };

/** A streamed content digest of a validated local file. */
export interface LocalMediaDigest {
  /** SHA-256 of the file content, lowercase hex. */
  readonly sha256: string;
  /** The number of bytes that were hashed. */
  readonly bytes: number;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Why a source was refused before any network call happened. */
export type MediaSourceErrorReason =
  /** `FB_MEDIA_DIR` is unset ⇒ local file access is disabled (C11). */
  | 'local_media_disabled'
  /** `FB_MEDIA_DIR` itself cannot be resolved (missing / not readable). */
  | 'media_dir_unreadable'
  /** Traversal, absolute escape, or a symlink resolving outside `FB_MEDIA_DIR`. */
  | 'outside_media_dir'
  | 'file_not_found'
  | 'file_unreadable'
  /** Directory, FIFO, socket, device — anything that is not a regular file. */
  | 'not_a_regular_file'
  /** Zero-byte file: Meta would reject it, so it fails fast locally (CC-MEDIA-5). */
  | 'empty_file'
  | 'file_too_large'
  /** The file is not in a format the target edge accepts (ad images, v2 ads §2). */
  | 'unsupported_format'
  /**
   * The file's size or content hash at upload time differs from what the plan
   * bound: the bytes about to be uploaded are not the bytes that were approved.
   */
  | 'file_changed'
  | 'malformed_url'
  /** Any scheme other than `https:` (`http:`, `file:`, `data:`, …). */
  | 'unsupported_url_scheme'
  /** `https://user:pass@host/…` — credentials must never be handed to Meta. */
  | 'url_has_credentials'
  /** `extraParams` tried to set a param this module owns (see {@link RESERVED_PHOTO_PARAMS}). */
  | 'reserved_param';

/**
 * A source rejected by LOCAL validation. Distinct from {@link GraphApiError}
 * because nothing was sent: no Graph code, no HTTP status, nothing to verify.
 * `reason` is the machine-readable discriminator the tool layer maps to guidance.
 */
export class MediaSourceError extends Error {
  override readonly name = 'MediaSourceError';
  readonly reason: MediaSourceErrorReason;
  /** The source as the caller supplied it (a path or a URL), for the message. */
  readonly source: string;

  constructor(reason: MediaSourceErrorReason, source: string, message: string) {
    super(message);
    this.reason = reason;
    this.source = source;
    Object.setPrototypeOf(this, MediaSourceError.prototype);
  }
}

// ---------------------------------------------------------------------------
// Local-file policy
// ---------------------------------------------------------------------------

/** Local-file policy inputs, mirroring the `Settings` fields they come from. */
export interface LocalMediaOptions {
  /** `Settings.mediaDir` (`FB_MEDIA_DIR`). Undefined ⇒ local paths refused (C11). */
  readonly mediaDir?: string;
  /** Local read ceiling; defaults to {@link DEFAULT_MAX_LOCAL_BYTES}. */
  readonly maxBytes?: number;
}

// ---------------------------------------------------------------------------
// Small internal helpers
// ---------------------------------------------------------------------------

/** The message of an unknown thrown value. Shared with `media-photos.ts`; not re-exported there. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'unknown error';
}

/** Read a Node `errno` code off an unknown thrown value. */
function errnoCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  const code: unknown = (err as { readonly code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Containment test on a path-separator boundary: `/media/a.jpg` is inside
 * `/media`, but `/media-evil/a.jpg` is NOT. Both arguments must already be
 * realpaths. Comparison is exact-case, which fails CLOSED on a case-insensitive
 * filesystem (a case-mismatched path is refused rather than accepted).
 */
function isInsideDir(root: string, target: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target.startsWith(prefix);
}

/**
 * A filename safe to place in a `Content-Disposition` header. Control
 * characters, quotes, backslashes, separators and U+FFFD (what a non-UTF-8 name
 * decodes to — CC-MEDIA-5) become `_`. `FormData` escapes the header too; this is
 * defense in depth plus a readable name in Meta's error messages.
 *
 * Exported for its own sake: NTFS refuses to hold a name containing `"` or a
 * control character, so the on-disk end of this check cannot run on Windows and
 * the sanitizer would otherwise be untested there.
 */
export function multipartFilename(name: string): string {
  let out = '';
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0;
    const unsafe =
      code < 0x20 ||
      code === 0x7f ||
      ch === '"' ||
      ch === '\\' ||
      ch === '/' ||
      ch === '�';
    out += unsafe ? '_' : ch;
  }
  const trimmed = out.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 200) : 'photo';
}

// ---------------------------------------------------------------------------
// Content type — a best-effort HINT only (C10)
// ---------------------------------------------------------------------------

interface MagicRule {
  readonly offset: number;
  readonly bytes: readonly number[];
  readonly type: string;
  /** Optional second signature (WebP / HEIF carry a brand after the box header). */
  readonly then?: { readonly offset: number; readonly bytes: readonly number[] };
}

const ASCII_RIFF = [0x52, 0x49, 0x46, 0x46];
const ASCII_WEBP = [0x57, 0x45, 0x42, 0x50];
const ASCII_FTYP = [0x66, 0x74, 0x79, 0x70];
/** ISO-BMFF major brands that denote a HEIF/HEIC still image (or sequence). */
const HEIF_BRANDS = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'];

/** Signatures for the formats a Page photo upload plausibly carries. */
const MAGIC_RULES: readonly MagicRule[] = [
  { offset: 0, bytes: [0xff, 0xd8, 0xff], type: 'image/jpeg' },
  {
    offset: 0,
    bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    type: 'image/png',
  },
  { offset: 0, bytes: [0x47, 0x49, 0x46, 0x38], type: 'image/gif' },
  {
    offset: 0,
    bytes: ASCII_RIFF,
    type: 'image/webp',
    then: { offset: 8, bytes: ASCII_WEBP },
  },
  // ISO-BMFF: `ftyp` alone is shared with MP4/MOV/3GP video, so the major brand
  // at offset 8 must name a HEIF image before the bytes are labelled HEIC.
  ...HEIF_BRANDS.map((brand): MagicRule => ({
    offset: 4,
    bytes: ASCII_FTYP,
    type: 'image/heic',
    then: { offset: 8, bytes: [...Buffer.from(brand, 'latin1')] },
  })),
  { offset: 0, bytes: [0x42, 0x4d], type: 'image/bmp' },
  { offset: 0, bytes: [0x49, 0x49, 0x2a, 0x00], type: 'image/tiff' },
  { offset: 0, bytes: [0x4d, 0x4d, 0x00, 0x2a], type: 'image/tiff' },
];

function matchesAt(data: Uint8Array, offset: number, bytes: readonly number[]): boolean {
  if (data.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (data[offset + i] !== bytes[i]) return false;
  }
  return true;
}

const EXTENSION_TYPES: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heic',
};

/**
 * Best-effort content type: magic numbers first (bytes cannot lie about
 * themselves), then the extension, then `application/octet-stream`. This is a
 * transport hint — it is NOT format validation, which stays with Meta (C10).
 */
export function detectPhotoContentType(data: Uint8Array, filename: string): string {
  for (const rule of MAGIC_RULES) {
    if (!matchesAt(data, rule.offset, rule.bytes)) continue;
    if (rule.then !== undefined && !matchesAt(data, rule.then.offset, rule.then.bytes)) {
      continue;
    }
    return rule.type;
  }
  return EXTENSION_TYPES[extname(filename).toLowerCase()] ?? FALLBACK_CONTENT_TYPE;
}

// ---------------------------------------------------------------------------
// Remote sources — scheme allowlist (SSRF hardening, CC-MEDIA-4)
// ---------------------------------------------------------------------------

/**
 * Validate and normalize a remote photo URL. Only `https:` is accepted: Meta,
 * not this process, performs the fetch, and the allowlist guarantees no caller
 * can steer a "remote" source into a local read (`file:`), an inline payload
 * (`data:`) or a cleartext fetch (`http:`). Embedded credentials are refused so
 * they cannot be handed to Meta or echoed into a log.
 *
 * @returns the normalized absolute URL to send as the `url` param.
 * @throws MediaSourceError (`malformed_url`, `unsupported_url_scheme`,
 *   `url_has_credentials`) — nothing is ever sent on the failure path.
 */
export function resolveRemoteMediaUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new MediaSourceError(
      'malformed_url',
      raw,
      `not a valid absolute URL: "${raw}". Supply a complete public ${ALLOWED_REMOTE_SCHEME}// URL to the image.`,
    );
  }
  if (url.protocol !== ALLOWED_REMOTE_SCHEME) {
    throw new MediaSourceError(
      'unsupported_url_scheme',
      raw,
      `refusing the "${url.protocol}" URL "${raw}": only ${ALLOWED_REMOTE_SCHEME}// media URLs are accepted. ` +
        'Facebook fetches the URL itself, so it must be publicly reachable over HTTPS; ' +
        'to publish a local file, set FB_MEDIA_DIR and pass a path instead.',
    );
  }
  if (url.username !== '' || url.password !== '') {
    throw new MediaSourceError(
      'url_has_credentials',
      raw,
      'refusing a media URL that embeds credentials — Facebook fetches this URL, so the ' +
        'credentials would be disclosed. Supply a URL that needs no authentication.',
    );
  }
  return url.toString();
}

// ---------------------------------------------------------------------------
// Local sources — FB_MEDIA_DIR realpath containment (C11 / CC-MEDIA-5)
// ---------------------------------------------------------------------------

function disabledError(requested: string): MediaSourceError {
  return new MediaSourceError(
    'local_media_disabled',
    requested,
    'local file uploads are disabled: FB_MEDIA_DIR is not set. Either set FB_MEDIA_DIR to a ' +
      'directory holding the media you want to publish, or pass a public https:// URL instead.',
  );
}

function outsideError(
  requested: string,
  mediaDir: string,
  detail: string,
): MediaSourceError {
  return new MediaSourceError(
    'outside_media_dir',
    requested,
    `refusing "${requested}": ${detail}. Only files inside FB_MEDIA_DIR ("${mediaDir}") may be ` +
      'uploaded, and symlinks are resolved before that check, so a link pointing outside is ' +
      'refused too.',
  );
}

/**
 * Resolve a caller-supplied local path to a canonical, contained, readable
 * regular file. Performs NO network I/O and reads no file bytes, so the tool
 * layer can call it in plan mode to validate a write before it happens.
 *
 * Containment is decided on the REALPATH of both the file and `mediaDir`
 * (`fs.realpath`), compared on a separator boundary — so `..` traversal, an
 * absolute path elsewhere, and a symlink inside the directory that points out of
 * it are all refused. Relative paths resolve against `mediaDir`, never the
 * process cwd.
 *
 * @throws MediaSourceError for every rejection; the reason discriminates.
 */
export async function resolveLocalMediaPath(
  requested: string,
  opts: LocalMediaOptions,
): Promise<ResolvedLocalMedia> {
  const configured = opts.mediaDir?.trim();
  if (configured === undefined || configured.length === 0) {
    // C11: no filesystem access at all while local media is disabled.
    throw disabledError(requested);
  }
  if (requested.trim().length === 0) {
    throw new MediaSourceError('file_not_found', requested, 'the file path is empty.');
  }

  let root: string;
  try {
    root = await realpath(configured);
  } catch (err) {
    throw new MediaSourceError(
      'media_dir_unreadable',
      requested,
      `FB_MEDIA_DIR ("${configured}") cannot be resolved (${errnoCode(err) ?? errorMessage(err)}) — ` +
        'point it at an existing, readable directory.',
    );
  }

  // Relative paths belong to the allowlisted directory, not the process cwd.
  const candidate = isAbsolute(requested)
    ? resolvePath(requested)
    : resolvePath(root, requested);

  let real: string;
  try {
    real = await realpath(candidate);
  } catch (err) {
    // Never become an existence oracle for the filesystem outside the allowlist:
    // if the lexical candidate is already out of bounds, report the boundary
    // rather than whether the file happens to exist.
    // The lexical check accepts the directory as CONFIGURED too: when
    // FB_MEDIA_DIR is itself reached through a symlink (macOS `/tmp`, `/var`),
    // an absolute path spelled under it is inside the allowlist, and a missing
    // file there is missing — not a path that escapes the directory.
    if (
      !isInsideDir(root, candidate) &&
      !isInsideDir(resolvePath(configured), candidate)
    ) {
      throw outsideError(
        requested,
        root,
        'the path resolves outside the allowed media directory',
      );
    }
    const code = errnoCode(err);
    if (code === 'EACCES' || code === 'EPERM') {
      throw new MediaSourceError(
        'file_unreadable',
        requested,
        `"${requested}" cannot be read (${code}) — check the file's permissions.`,
      );
    }
    throw new MediaSourceError(
      'file_not_found',
      requested,
      `"${requested}" does not exist inside FB_MEDIA_DIR ("${root}").`,
    );
  }

  if (!isInsideDir(root, real)) {
    // Covers `..` traversal, an absolute path elsewhere, AND a symlink inside the
    // directory whose target sits outside it.
    throw outsideError(
      requested,
      root,
      'after resolving symlinks the file lies outside the allowed media directory',
    );
  }

  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(real);
  } catch (err) {
    // The realpath resolved a moment ago, so this is a race (the file was
    // removed or its permissions changed). Report it as a source error rather
    // than letting a raw errno escape a validation function.
    throw new MediaSourceError(
      'file_not_found',
      requested,
      `"${requested}" disappeared while it was being validated (${errnoCode(err) ?? errorMessage(err)}).`,
    );
  }
  if (!info.isFile()) {
    throw new MediaSourceError(
      'not_a_regular_file',
      requested,
      `"${requested}" is not a regular file — pass a path to an image file.`,
    );
  }
  if (info.size === 0) {
    throw new MediaSourceError(
      'empty_file',
      requested,
      `"${requested}" is empty (0 bytes) — Facebook would reject it.`,
    );
  }
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_LOCAL_BYTES;
  if (info.size > maxBytes) {
    throw new MediaSourceError(
      'file_too_large',
      requested,
      `"${requested}" is ${String(info.size)} bytes, above this server's ${String(maxBytes)}-byte ` +
        'local upload ceiling. Resize the image or raise the ceiling.',
    );
  }
  try {
    await access(real, fsConstants.R_OK);
  } catch (err) {
    throw new MediaSourceError(
      'file_unreadable',
      requested,
      `"${requested}" is not readable (${errnoCode(err) ?? errorMessage(err)}) — check its permissions.`,
    );
  }

  return { path: real, filename: multipartFilename(basename(real)), bytes: info.size };
}

/**
 * `O_NOFOLLOW` where the platform has it (0 elsewhere, e.g. Windows). Applied to
 * the already-resolved realpath, whose final component is by definition not a
 * symlink: if it HAS become one between validation and read, the open fails
 * instead of following it. This narrows — it cannot fully close — the TOCTOU
 * window on a directory the operator has explicitly allowlisted.
 *
 * `O_NONBLOCK` (a no-op on a regular file) stops a path swapped for a FIFO after
 * validation from blocking the open forever waiting for a writer; the fstat
 * below then refuses it as `not_a_regular_file`.
 */
const OPEN_FLAGS: number =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

/** Chunk size for the bounded local read. */
const READ_CHUNK_BYTES = 1024 * 1024;

/**
 * Read the whole file but never buffer more than `maxBytes + 1` bytes: the size
 * check runs on the bytes actually read, not only on an earlier `fstat`, so a
 * file that grows between the check and the read cannot bypass the memory
 * ceiling. Returns `undefined` when the file is larger than `maxBytes`.
 */
async function readAtMost(
  handle: Awaited<ReturnType<typeof open>>,
  maxBytes: number,
): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const want = Math.min(READ_CHUNK_BYTES, maxBytes + 1 - total);
    const chunk = Buffer.allocUnsafe(want);
    const { bytesRead } = await handle.read(chunk, 0, want, null);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
    if (total > maxBytes) return undefined;
  }
  return Buffer.concat(chunks, total);
}

/**
 * Re-prove containment for the file actually OPENED. `O_NOFOLLOW` guards only
 * the final path component: a directory on the way that became a symlink after
 * validation would be followed silently, and bytes from outside FB_MEDIA_DIR
 * would be uploaded. So, after the open, the validated realpath must still
 * resolve to itself AND name the very inode the handle holds — a swap that is
 * reverted between the open and this check is caught by the inode comparison.
 */
async function assertHandleStillContained(
  handle: Awaited<ReturnType<typeof open>>,
  validatedPath: string,
  requested: string,
): Promise<void> {
  const changed = (detail: string): MediaSourceError =>
    new MediaSourceError(
      'outside_media_dir',
      requested,
      `refusing "${requested}": ${detail} after it was validated, so it was not ` +
        'uploaded. Only regular files inside FB_MEDIA_DIR may be uploaded.',
    );
  let realNow: string;
  let pathInfo: BigIntStats;
  try {
    realNow = await realpath(validatedPath);
    pathInfo = await stat(validatedPath, { bigint: true });
  } catch (err) {
    throw new MediaSourceError(
      'file_not_found',
      requested,
      `"${requested}" disappeared while it was being read (${errnoCode(err) ?? errorMessageOf(err)}).`,
    );
  }
  if (realNow !== validatedPath) {
    throw changed(
      'its path now resolves elsewhere (a directory on the way became a symlink)',
    );
  }
  const handleInfo = await handle.stat({ bigint: true });
  if (handleInfo.ino !== pathInfo.ino || handleInfo.dev !== pathInfo.dev) {
    throw changed(
      'the file opened is not the file at the validated path (it was swapped)',
    );
  }
}

/** SHA-256 of a byte buffer, lowercase hex — the form a plan binds. */
export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Open an already-validated local file and re-run the checks against the open
 * handle, so they describe the bytes that will be read. The caller owns the
 * returned handle and must close it.
 */
async function openValidatedLocalFile(
  resolved: ResolvedLocalMedia,
  requested: string,
  maxBytes: number,
): Promise<Awaited<ReturnType<typeof open>>> {
  let handle;
  try {
    handle = await open(resolved.path, OPEN_FLAGS);
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ELOOP') {
      // Not `outsideError`: we do not know where the new link points, only that
      // it appeared after validation, so the message must not claim a directory.
      throw new MediaSourceError(
        'outside_media_dir',
        requested,
        `refusing "${requested}": it became a symlink after it was validated, so it was ` +
          'not followed. Only regular files inside FB_MEDIA_DIR may be uploaded.',
      );
    }
    throw new MediaSourceError(
      'file_unreadable',
      requested,
      `"${requested}" could not be opened (${code ?? errorMessage(err)}).`,
    );
  }
  try {
    await assertHandleStillContained(handle, resolved.path, requested);
    // Re-stat through the open handle: the checks now describe the bytes we read.
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new MediaSourceError(
        'not_a_regular_file',
        requested,
        `"${requested}" is not a regular file — pass a path to an image file.`,
      );
    }
    if (info.size === 0) {
      throw emptyFileError(requested);
    }
    if (info.size > maxBytes) {
      throw new MediaSourceError(
        'file_too_large',
        requested,
        `"${requested}" is ${String(info.size)} bytes, above this server's ${String(maxBytes)}-byte ` +
          'local upload ceiling. Resize the image or raise the ceiling.',
      );
    }
    return handle;
  } catch (err) {
    await handle.close();
    throw err;
  }
}

function emptyFileError(requested: string): MediaSourceError {
  return new MediaSourceError(
    'empty_file',
    requested,
    `"${requested}" is empty (0 bytes) — Facebook would reject it.`,
  );
}

function grewPastCeilingError(requested: string, maxBytes: number): MediaSourceError {
  return new MediaSourceError(
    'file_too_large',
    requested,
    `"${requested}" grew past this server's ${String(maxBytes)}-byte local upload ceiling ` +
      'while it was being read. Resize the image or raise the ceiling.',
  );
}

/**
 * The refusal for bytes that no longer hash to what the plan bound, worded the
 * same for every local upload path.
 */
function contentChangedError(
  requested: string,
  actualSha256: string,
  boundSha256: string,
): MediaSourceError {
  return new MediaSourceError(
    'file_changed',
    requested,
    `"${requested}" no longer has the content the plan was built for (SHA-256 is now ` +
      `${actualSha256.slice(0, 12)}…, the plan bound ${boundSha256.slice(0, 12)}…) — the file ` +
      'changed after it was validated, so it was not uploaded. Preview the call again to bind the current file.',
  );
}

/**
 * Buffer an already-validated local file, re-checking its size against the
 * handle. With `expectedSha256`, the buffered bytes — the very buffer that will
 * be uploaded, so the check cannot be raced — must hash to it.
 */
export async function readResolvedLocalPhoto(
  resolved: ResolvedLocalMedia,
  requested: string,
  opts: LocalMediaOptions,
  expectedSha256?: string,
): Promise<LocalPhotoBytes> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_LOCAL_BYTES;
  const handle = await openValidatedLocalFile(resolved, requested, maxBytes);
  try {
    const data = await readAtMost(handle, maxBytes);
    if (data === undefined) {
      throw grewPastCeilingError(requested, maxBytes);
    }
    if (data.byteLength === 0) {
      throw emptyFileError(requested);
    }
    if (expectedSha256 !== undefined) {
      const actual = sha256Hex(data);
      if (actual !== expectedSha256) {
        throw contentChangedError(requested, actual, expectedSha256);
      }
    }
    return {
      path: resolved.path,
      filename: resolved.filename,
      bytes: data.byteLength,
      data,
      contentType: detectPhotoContentType(data, resolved.filename),
    };
  } finally {
    await handle.close();
  }
}

/**
 * Validate a local path and buffer its bytes. Convenience wrapper over
 * {@link resolveLocalMediaPath} for callers that want the file in one step.
 *
 * With `expectedSha256`, the buffered bytes must hash to it or the read fails
 * with `file_changed` — the upload-time half of a plan's content binding.
 */
export async function readLocalPhoto(
  requested: string,
  opts: LocalMediaOptions,
  expectedSha256?: string,
): Promise<LocalPhotoBytes> {
  const resolved = await resolveLocalMediaPath(requested, opts);
  return readResolvedLocalPhoto(resolved, requested, opts, expectedSha256);
}

/**
 * Stream a validated local file through SHA-256 without buffering it: one read
 * chunk is held at a time, so a preview can bind the content of a large video
 * without loading it into memory. The same open-time checks as an upload read
 * apply (containment, regular file, size ceiling).
 */
export async function digestLocalMedia(
  resolved: ResolvedLocalMedia,
  requested: string,
  opts: LocalMediaOptions,
): Promise<LocalMediaDigest> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_LOCAL_BYTES;
  const handle = await openValidatedLocalFile(resolved, requested, maxBytes);
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let total = 0;
    for (;;) {
      const want = Math.min(READ_CHUNK_BYTES, maxBytes + 1 - total);
      const { bytesRead } = await handle.read(chunk, 0, want, null);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      total += bytesRead;
      if (total > maxBytes) throw grewPastCeilingError(requested, maxBytes);
    }
    if (total === 0) throw emptyFileError(requested);
    return { sha256: hash.digest('hex'), bytes: total };
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------------------
// Source preparation — all local checks BEFORE any upload
// ---------------------------------------------------------------------------

/**
 * Run the local validation for one source: scheme-check a URL, or resolve and
 * stat a local path. No network I/O, no file bytes read.
 */
export async function preparePhotoSource(
  source: PhotoSource,
  opts: LocalMediaOptions,
): Promise<PreparedPhotoSource> {
  if (source.kind === 'url') {
    return { kind: 'url', url: resolveRemoteMediaUrl(source.url) };
  }
  return {
    kind: 'local',
    file: await resolveLocalMediaPath(source.path, opts),
    ...(source.sha256 !== undefined ? { sha256: source.sha256 } : {}),
  };
}

/**
 * Prepare every source, in order, failing on the FIRST invalid one. Called
 * before the first upload of a multi-photo post so a locally detectable mistake
 * (bad scheme, missing file, path escape) can never leave orphaned unpublished
 * children behind (CC-MEDIA-10).
 */
export async function preparePhotoSources(
  sources: readonly PhotoSource[],
  opts: LocalMediaOptions,
): Promise<PreparedPhotoSource[]> {
  const prepared: PreparedPhotoSource[] = [];
  for (const source of sources) {
    prepared.push(await preparePhotoSource(source, opts));
  }
  return prepared;
}
