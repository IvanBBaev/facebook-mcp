// Defensive response parsing (X10 split of `media-video.ts`).

import { parseFileOffset } from '../../core/index.js';
import type { FbResponse } from '../../core/index.js';

// ---------------------------------------------------------------------------
// Internal: defensive value readers (every Graph field may be absent/typed oddly)
// ---------------------------------------------------------------------------

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * A Graph node id off the wire (CC-NET-2). Strings only, and never coerced.
 *
 * `fbRequest` CASTS the body, so an id arriving as a JSON number is a thing this
 * edge can do — and a number cannot be rescued. Graph ids run past the
 * safe-integer range, so the low digits are gone before `JSON.parse` hands the
 * value over, and `String(n)` would mint a plausible-looking id for a node that
 * does not exist: an `upload_session_id` the whole file is then uploaded into,
 * or a `video_id` the caller polls and publishes while the video they actually
 * uploaded goes unwatched. Reporting no id is the only honest answer, and both
 * callers already fail closed on it — `start` refuses before a byte moves, and
 * `finish` keeps the id the start phase assigned.
 */
export function readId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Non-negative integer offsets, whether Graph sent them as numbers or strings. */
export function readOffset(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 ? raw : undefined;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : undefined;
  }
  return undefined;
}

/** `JSON.stringify` that never throws (a cyclic body must not break offset parsing). */
function safeStringify(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/**
 * The server-confirmed next offset after a chunk write, read through F08's ONE
 * offset parser: response headers first, then the JSON body
 * (`file_offset`/`offset`/`start_offset`). The body arrives already parsed, so it
 * is re-serialized for the parser rather than duplicating its key list here.
 */
export function offsetFromResponse(res: FbResponse<unknown>): number | undefined {
  const fromHeaders = parseFileOffset(res.headers);
  if (fromHeaders !== undefined) return fromHeaders;
  const text = safeStringify(res.data);
  return text === undefined ? undefined : parseFileOffset(res.headers, text);
}

/**
 * Did a 2xx chunk response explicitly decline the bytes? `fbRequest` casts the
 * body unvalidated, so only a `success` flag that is present and not `true`
 * (`false`, `"false"`, `0`, `null`) counts as a refusal — the same rule the
 * finish phase applies.
 */
export function chunkRefused(res: FbResponse<unknown>): boolean {
  const rec = asRecord(res.data);
  if (rec === undefined || !('success' in rec)) return false;
  return rec['success'] !== true;
}

export function endOffsetFromResponse(res: FbResponse<unknown>): number | undefined {
  return readOffset(asRecord(res.data)?.['end_offset']);
}
