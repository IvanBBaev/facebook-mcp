// Payload, option and upload-path guards (X10 split of `media-reels.ts`).

import { REEL_UPLOAD_PATH_PREFIX } from './constants.js';
import { localReelError } from './errors.js';

/**
 * Reject a payload there is no point uploading.
 *
 * Shared by the dry run, the transfer loop and the full publish so all three
 * agree: a plan that happily previews a 0-byte Reel the apply step then refuses
 * is worse than no plan at all.
 */
export function assertReelPayload(byteLength: number, label = 'Reel'): void {
  if (!Number.isSafeInteger(byteLength) || byteLength <= 0) {
    throw localReelError(
      'transfer',
      'constraint',
      'validation',
      `The ${label} binary is empty (${String(byteLength)} bytes). Nothing was uploaded. Supply the video file.`,
    );
  }
}

/**
 * Validate a numeric tuning knob from {@link ReelsDeps} before it can reach the
 * transfer loop.
 *
 * This is not defensive noise: `NaN` is the dangerous input. `Math.max(1, NaN)`
 * is `NaN`, and a `NaN` chunk size makes every offset `NaN`, so `while (offset <
 * total)` is false on the first test and the loop would return "uploaded"
 * having sent nothing. A `NaN` resume budget is worse — `resumes >= NaN` is
 * always false, so the resume loop would never end. Both are rejected loudly
 * here, before a single byte moves.
 */
export function intOption(
  value: number | undefined,
  fallback: number,
  min: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min) {
    throw localReelError(
      'transfer',
      'constraint',
      'validation',
      `\`${name}\` must be a safe integer of at least ${String(min)}; received ${String(value)}. Nothing was uploaded.`,
    );
  }
  return value;
}

/**
 * Derive the relative rupload path from Meta's `upload_url`.
 *
 * The URL is treated as untrusted input: its host must be exactly the
 * allowlisted rupload host, otherwise the binary would be shipped somewhere the
 * host allowlist never approved (CC-NET-7). Only the hostname is ever surfaced —
 * never the full URL.
 *
 * Only `pathname` is kept, which normalises any `..` segments away and drops the
 * query string. Dropping the query is deliberate on both counts: core's rupload
 * builder takes a path (auth rides in a header), and an upload URL's query is
 * exactly where a credential would sit — it must never be echoed onto our wire
 * URL or into a log (C3).
 *
 * The path is returned exactly as Meta gave it. Its layout is
 * `/video-upload/{version}/{video-id}` — the version is the SECOND segment,
 * unlike a Graph edge path — and `core/http-upload.ts` honours that by never
 * injecting a version into a rupload path.
 */
export function ruploadPathForReel(
  uploadUrl: string | undefined,
  videoId: string,
  apiVersion: string,
  ruploadHost: string,
): string {
  // A fallback target can contain only one literal id segment.
  if (
    videoId.length === 0 ||
    videoId === '.' ||
    videoId === '..' ||
    /[\s/?#%\\]/u.test(videoId)
  ) {
    throw localReelError(
      'start',
      'constraint',
      'validation',
      'The reserved video id cannot identify a single upload target. No bytes were sent and nothing was published.',
    );
  }
  const fallback = `/${REEL_UPLOAD_PATH_PREFIX}/${apiVersion}/${videoId}`;
  if (uploadUrl === undefined || uploadUrl.length === 0) return fallback;

  let parsed: URL;
  try {
    parsed = new URL(uploadUrl);
  } catch {
    return fallback;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== ruploadHost) {
    throw localReelError(
      'start',
      'constraint',
      'validation',
      `The Reels start phase returned an upload target on host "${parsed.hostname}" (${parsed.protocol}), which is not the allowlisted rupload host "${ruploadHost}". Refusing to upload off the allowlist.`,
    );
  }
  // Match only the documented path family. Other layouts are opaque.
  // Never substitute a different target when Graph explicitly named one.
  const path = parsed.pathname;
  if (path.startsWith(`/${REEL_UPLOAD_PATH_PREFIX}/`)) {
    const [, , version, target, ...rest] = path.split('/');
    let matches = false;
    if (
      version &&
      target &&
      (rest.length === 0 || (rest.length === 1 && rest[0] === ''))
    ) {
      try {
        matches = decodeURIComponent(target) === videoId;
      } catch {
        // A malformed encoded segment cannot confirm the reservation.
      }
    }
    if (!matches) {
      throw localReelError(
        'start',
        'constraint',
        'validation',
        'The upload target does not match the reserved video. No bytes were sent and nothing was published.',
      );
    }
  }
  return path.length > 1 ? path : fallback;
}
