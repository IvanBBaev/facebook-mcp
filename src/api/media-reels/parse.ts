// Defensive response parsing (X10 split of `media-reels.ts`).

import { parseFileOffset } from '../../core/index.js';
import type { FbResponse } from '../../core/index.js';

// ---------------------------------------------------------------------------
// 6. Defensive response parsing
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

/**
 * A string field off the wire — strings only, and never coerced (CC-NET-2).
 *
 * `fbRequest` CASTS the body, so a `video_id` or a `post_id` arriving as a JSON
 * number is a thing this edge can do, and a number cannot be rescued: Graph ids
 * run past the safe-integer range, so the low digits are gone before
 * `JSON.parse` hands the value over. `String(n)` would mint a plausible-looking
 * id for a video that does not exist — and on this edge that id is the upload
 * target, so the whole file would be transferred and then committed against
 * somebody else's node. Reporting no id is the only honest answer; the start
 * phase fails closed on it before a single byte moves.
 */
export function stringField(
  rec: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = rec?.[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/**
 * Did the finish response NAME an id, whatever shape it arrived in?
 *
 * This is deliberately not the same question as "can we hand that id back".
 * `stringField` refuses a rounded numeric id, and that refusal must not be
 * re-read as "Graph confirmed nothing": a numeric `post_id` is Graph
 * ACKNOWLEDGING the publish, it is simply not a handle we can trust. Conflating
 * the two would raise the `ambiguous` failure below for a write Graph has
 * already confirmed, sending the operator to verify a live Reel over an optional
 * field they do not need — a Reel is addressed by its `video_id`, which this
 * module has held since the start phase.
 */
export function namesAnId(rec: Record<string, unknown> | undefined): boolean {
  return ['post_id', 'id'].some((key) => {
    const value = rec?.[key];
    return (
      stringField(rec, key) !== undefined ||
      (typeof value === 'number' && Number.isInteger(value) && value > 0)
    );
  });
}

export function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** The caller's own cancellation, rethrown raw by the transport (`AbortError`). */
export function isAbortError(err: unknown): err is Error {
  return err instanceof Error && err.name === 'AbortError';
}

/**
 * Read the server's offset out of a chunk response.
 *
 * Headers go through core's `parseFileOffset` verbatim. The body is handed to the
 * SAME parser (re-serialised, since the client already parsed the JSON) so there
 * is exactly one interpretation of the wire's offset fields in the codebase — a
 * second hand-rolled reader here is how the two layers would drift apart.
 */
export function serverOffsetOf(res: FbResponse<unknown>): number | undefined {
  const fromHeaders = parseFileOffset(res.headers);
  if (fromHeaders !== undefined) return fromHeaders;
  const rec = asRecord(res.data);
  if (rec === undefined) return undefined;
  try {
    return parseFileOffset({}, JSON.stringify(rec));
  } catch {
    // Non-serialisable payload (BigInt, cycle): treat as "server said nothing".
    return undefined;
  }
}

/** Distinguish a missing position from one the common parser could not read. */
export function hasOffsetField(res: FbResponse<unknown>): boolean {
  const rec = asRecord(res.data);
  return (
    ['file_offset', 'offset', 'upload-offset'].some((key) =>
      Object.hasOwn(res.headers, key),
    ) ||
    (rec !== undefined &&
      ['file_offset', 'offset', 'start_offset'].some((key) => Object.hasOwn(rec, key)))
  );
}

/** A bare false or a present success flag other than true refuses the bytes. */
export function chunkRefused(res: FbResponse<unknown>): boolean {
  if (res.data === false) return true;
  const rec = asRecord(res.data);
  if (rec === undefined || !('success' in rec)) return false;
  return rec['success'] !== true;
}
