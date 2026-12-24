// MCP result shaper (task F12, clusters C3 / CC-PAGE-4 / CC-MCP-4 / CC-MCP-7).
//
// Turns a raw typed payload (the parsed Graph `data`, or a server-owned
// envelope) into an MCP {@link ToolResult}. Four responsibilities, applied in a
// fixed order so security always precedes size management:
//
//   1. STRUCTURAL token/paging strip (C3 / CC-PAGE-4). Graph embeds the live
//      `access_token` in `paging.next` / `paging.previous` / `paging.cursors`
//      URLs — including nested field-expansion paging — so the shaper walks the
//      payload and (a) drops every `paging` object recursively and (b) neutralizes
//      any `access_token=…` occurrence inside any remaining string, plus any
//      token-bearing field. Cursors surface only as opaque `after` values (owned
//      by the pagination helper), never as token-bearing URLs. Depth/cycle-safe.
//      The same walk is also where the payload becomes JSON-SAFE: `http.ts`
//      returns `data as T` — a cast, never a validation — so every step after
//      this one would otherwise be trusting a shape nobody checked. A shaper
//      that throws converts a successful Graph call into a crash, which costs
//      the operator both the answer and the reason.
//
//   2. VALUE redaction (C3). The stripped clone is passed through the injected
//      {@link Redactor} — the single value-based choke-point that scrubs raw
//      secret VALUES (EAA tokens, app secret, appsecret_proof, FB_HTTP_TOKEN,
//      `{app-id}|{app-secret}`) wherever they survive. Defense in depth: the
//      shaper strips tokens structurally AND redacts values.
//
//   3. STRUCTURE-AWARE truncation (CC-MCP-4). If the compact JSON exceeds
//      `maxResultChars` the shaper first drops any string leaf longer than the
//      whole budget (it could never be shown), then trims arrays (largest first, via a prefix
//      binary search) and drops oversized string leaves — never a mid-string or
//      mid-structure cut — and appends an honest truncation note. The output is
//      always valid JSON. Lists lose items from the END only, and a result that
//      lost any gives up its top-level `nextCursor` (AUX-02): the cursor resumes
//      after the page Graph returned, past the items dropped here.
//
//   4. RENDER. A shaped result is text-only (CC-MCP-7): a single compact
//      JSON {@link ToolTextContent}. `structuredContent` is emitted ONLY for
//      server-owned envelopes (whoami / usage) via {@link shapeEnvelope}, whose
//      structured field is left un-truncated so it stays valid against the
//      tool's `outputSchema`. A tool that declares any other `outputSchema` gets
//      its structured field from `defineTool` ({@link mirrorStructured}).
//
// OVERFLOW POLICY for results with a declared `outputSchema` (ARC-14, C03). MCP
// wants the root of an output schema to be a plain object, so a cut result
// cannot be a second union branch; the schema builders in `define.ts` describe
// the whole and the cut form in one object instead.
//
//   - Server-owned envelopes (`shapeEnvelope`) are small and are never cut.
//   - Every other result is cut to `maxResultChars`, and `structuredContent` is
//     the parsed text: the two always say the same thing, and nothing dropped
//     from the text comes back through the other channel.
//   - A cut changes a result only in ways the builders allow: a list loses items
//     from its end, a long string becomes `[dropped N chars]`, `nextCursor` goes
//     away, `truncated` turns true, `notes` / `_truncation` say so. If that is
//     not enough, `dropped` replaces every list, object and long field, which is
//     why the builders make those optional.
//   - {@link ANCHOR_KEYS} outlive every cut, so the schemas can require them.
//   - Error results are {@link ErrorResult} text without `structuredContent`; the
//     declared schema describes success only. Clients check `structuredContent`
//     even on an error, so an error may carry one only if it fits the schema
//     (`facebook_whoami` does, through `shapeEnvelope`).

import type {
  ErrorCategory,
  Redactor,
  SavedRepliesErrorCode,
  ToolResult,
  ToolTextContent,
  WriteTier,
} from '../core/index.js';
import { isTainted, TAINT_WARNING_SHORT } from './taint.js';
import type { WriteGateErrorCode } from './write-mode.js';

/** Marker substituted for a stripped access token (distinct from the redactor's placeholder). */
const STRIPPED_TOKEN = '[STRIPPED_TOKEN]';

/** Marker substituted for a node that closes a reference cycle (keeps output JSON-safe). */
const CIRCULAR = '[CIRCULAR]';

/** Marker substituted for a subtree deeper than {@link MAX_DEPTH}. */
const TRUNCATED = '[TRUNCATED]';

/** Marker substituted for a property whose accessor threw while being read. */
const UNREADABLE = '[UNREADABLE]';

/**
 * How far the strip will descend before cutting the subtree off.
 *
 * `JSON.parse` accepts nesting thousands of levels deep, so the body arriving
 * from Graph has ALREADY been accepted by the parser: a plain recursive walk
 * blows the stack somewhere past ~4 000 levels and turns a successful call into
 * a `RangeError` the tool cannot recover from. Nesting depth is not ours to
 * choose — it is a field of an attacker-influenced response — so the walk has
 * to be the robust half of the pair. Two hundred is far past anything Graph
 * returns and far short of the recursion limit; it matches the same cap in
 * `core/redact.ts`, which runs immediately after this on the same clone.
 */
const MAX_DEPTH = 200;

/** Graph's pagination metadata key — dropped wholesale (C3 / CC-PAGE-4). */
const PAGING_KEY = 'paging';

/** Field names whose string value is a raw credential and is neutralized structurally. */
const TOKEN_KEYS: ReadonlySet<string> = new Set([
  'access_token',
  'client_secret',
  'appsecret_proof',
  'client_token',
]);

/** Neutralizes an `access_token=<value>` occurrence inside any string (URL query, etc.). */
const ACCESS_TOKEN_IN_STRING = /access_token=[^&#\s"']*/gi;

/**
 * Chars held back from the budget so the truncation note appended afterwards
 * still fits under `maxResultChars`. It has to cover the longest note the
 * builder can emit plus the JSON that carries it; a test pins that against the
 * smallest `FB_MAX_RESULT_CHARS` the settings loader accepts.
 */
const NOTE_RESERVE = 256;

/** Top-level cursor of a listing result (the C02 list contract). */
const CURSOR_KEY = 'nextCursor';

/**
 * Extra chars held back when the result carries a cursor: withdrawing it adds
 * `truncated` and a `notes` entry (see {@link withdrawCursor}) after the body
 * has been fitted.
 */
const PAGING_RESERVE = 256;

/** String leaves longer than this are candidates for dropping during truncation. */
const BIG_STRING_THRESHOLD = 128;

/** Reserved key that carries the truncation note inside the (still-valid) JSON. */
const TRUNCATION_KEY = '_truncation';

/**
 * Top-level scalars a cut keeps before all others: what a write did, the plan to
 * apply, whether a listing is complete. An error keeps its `code` first.
 */
const ANCHOR_KEYS: readonly string[] = [
  'status',
  'applied',
  'planId',
  'tool',
  'truncated',
];
const ERROR_ANCHOR_KEYS: readonly string[] = ['code'];

/** Inputs the shaper needs from the tool context. */
export interface ShapeOptions {
  /** Structure-aware truncation budget in characters (`Settings.maxResultChars`). */
  readonly maxResultChars: number;
  /** Value-based redaction choke-point, applied as the final security pass (C3). */
  readonly redactor: Redactor;
  /** Marks the produced result as an error result (`ToolResult.isError`). */
  readonly isError?: boolean;
}

// ---------------------------------------------------------------------------
// The error envelope (C01)
// ---------------------------------------------------------------------------

/**
 * Every value `ErrorResult.code` can take. Always a string: Graph's own numeric
 * code is `graphCode`. New codes are additive; a published one never changes
 * meaning.
 */
export type ErrorCode =
  | 'invalid_arguments'
  | 'unknown_argument'
  | 'unknown_tool'
  | 'tool_disabled'
  | 'graph_error'
  | 'ambiguous_write'
  | 'request_failed'
  | 'tool_error'
  | WriteGateErrorCode
  | SavedRepliesErrorCode;

/** What a code means, and the defaults the server ships with it. */
export interface ErrorCodeInfo {
  /** One sentence for docs/error-catalog.md, which is generated from this table. */
  readonly meaning: string;
  /** Absent when the failure decides it (a Graph error carries its own). */
  readonly category?: ErrorCategory;
  readonly retryable?: boolean;
  /** The next step, when one sentence is right for every case of the code. */
  readonly action?: string;
}

/** The error-code catalogue: the single source of docs/error-catalog.md's table. */
export const ERROR_CODES: Readonly<Record<ErrorCode, ErrorCodeInfo>> = {
  invalid_arguments: {
    meaning: 'An argument is missing or has the wrong shape. Nothing was run.',
    category: 'validation',
    retryable: false,
    action: 'Correct the arguments listed in `issues` and call the tool again.',
  },
  unknown_argument: {
    meaning: 'The call names an argument this tool does not have. Nothing was run.',
    category: 'validation',
    retryable: false,
    action:
      'Rename or remove the unknown argument (`didYouMean` lists likely names), correct any ' +
      'other entry in `issues`, and call the tool again.',
  },
  unknown_tool: {
    meaning: 'No tool of that name is available. Nothing was run.',
    category: 'validation',
    retryable: false,
    action: 'Call one of the tools in `didYouMean`, or pick a name from tools/list.',
  },
  tool_disabled: {
    meaning: 'The tool exists but the operator configuration leaves it out.',
    category: 'unsupported',
    retryable: false,
    action: 'Tell the operator which setting `error` names; no other call can enable it.',
  },
  graph_error: {
    meaning: 'Facebook answered with a Graph error; `graphCode` holds its number.',
  },
  ambiguous_write: {
    meaning:
      'The write may have landed: the request was sent and its outcome is unknown.',
    category: 'ambiguous',
    retryable: false,
  },
  request_failed: {
    meaning:
      'The request failed without a Graph error code: a network fault, an unusable answer, ' +
      'or a refusal by this server.',
  },
  tool_error: {
    meaning: 'The tool failed for the reason in `error`; nothing more is known.',
  },
  plan_not_found: {
    meaning: 'The `plan_id` is unknown, already used, or being applied by another call.',
    category: 'validation',
    retryable: false,
    action:
      'Check whether the plan was already applied; if it was not, preview again without ' +
      '`apply` and use the new `plan_id`.',
  },
  plan_expired: {
    meaning: 'The plan is older than its lifetime. Nothing was written.',
    category: 'validation',
    retryable: false,
    action: 'Preview again without `apply`, then apply with the new `plan_id`.',
  },
  plan_mismatch: {
    meaning: 'The apply call differs from the plan it names. Nothing was written.',
    category: 'validation',
    retryable: false,
    action:
      'Repeat the previewed arguments exactly, or preview the new ones without `apply` first.',
  },
  confirmation_denied: {
    meaning: 'The out-of-band confirmation was refused or failed. Nothing was written.',
    category: 'permission',
    retryable: false,
    action:
      'Follow `error`. Repeat the write only once the human operator has approved it.',
  },
  confirmation_unavailable: {
    meaning: 'The write needs confirmation and the server has no way to ask for it.',
    category: 'unsupported',
    retryable: false,
    action: 'Tell the operator: the server installation is at fault, not the call.',
  },
  tier_mismatch: {
    meaning: 'The tool asked for a write tier it does not declare. Nothing was written.',
    category: 'unsupported',
    retryable: false,
    action: 'Report it as a server bug; no argument changes it.',
  },
  secret_in_payload: {
    meaning: 'An argument carries a credential. Nothing was planned or sent.',
    category: 'validation',
    retryable: false,
    action: 'Remove the credential from the field `error` names.',
  },
  config_error: {
    meaning: 'The local saved-replies store is not usable as configured.',
    category: 'validation',
    retryable: false,
    action: 'Tell the operator what `error` says; the arguments are not at fault.',
  },
  conflict: {
    meaning: 'A saved reply conflicts with one that already exists.',
    category: 'validation',
    retryable: false,
  },
  not_found: {
    meaning: 'There is no saved reply with that id.',
    category: 'not_found',
    retryable: false,
  },
  limit: {
    meaning: 'A saved-replies size or count limit was reached.',
    category: 'validation',
    retryable: false,
  },
};

/** One problem with one argument of a refused call. */
export interface ArgumentIssue {
  /** Dotted path of the argument, e.g. `targeting.geo.0`; empty for the whole call. */
  readonly path: string;
  /** What is wrong with it. Never quotes the value that was sent. */
  readonly problem: string;
  /** The type or the allowed values, when known. */
  readonly expected?: string;
  /** A likely fix, when there is one. */
  readonly hint?: string;
}

/**
 * The one shape of an error result (`isError: true`), as JSON text. `error` and
 * `code` are always present; every other field is absent, never `null`, when it
 * does not apply. Decide from `code`, `retryable` and `nextTool`; `error` and
 * `action` are prose.
 *
 * A type alias rather than an interface, so a value passes as the plain record
 * {@link shapeResult} and the tool helpers take. A package may add its own fields
 * beside these (`applied`, `cleanup`, …).
 */
export type ErrorResult = {
  /** What happened, in one message (redacted by the shaper). */
  readonly error: string;
  readonly code: ErrorCode;
  readonly category?: ErrorCategory;
  /** Whether the identical call can succeed later. */
  readonly retryable?: boolean;
  /** What to do next. */
  readonly action?: string;
  /** The tool to run next, when one helps. */
  readonly nextTool?: string;
  /** Surfaced cool-down estimate. */
  readonly retryAfterMs?: number;

  /** Argument problems (`invalid_arguments`, `unknown_argument`). */
  readonly issues?: readonly ArgumentIssue[];
  /** Likely names, best first (`unknown_argument`, `unknown_tool`). */
  readonly didYouMean?: readonly string[];

  /** Graph's numeric error code. Absent when Graph sent none. */
  readonly graphCode?: number;
  readonly subcode?: number;
  /** Graph's error type, e.g. `OAuthException`. */
  readonly type?: string;
  readonly httpStatus?: number;
  readonly fbtraceId?: string;
  /** Meta's own headline and reason, length-bounded. */
  readonly userTitle?: string;
  readonly userMessage?: string;
  /** Usage percentages of the refusing response. */
  readonly usage?: Readonly<Record<string, number>>;

  /** The write tool and tier a gate refusal concerns. */
  readonly tool?: string;
  readonly tier?: WriteTier;
};

/** An {@link ErrorResult} with the catalogue defaults of its code filled in. */
export function errorResult(
  code: ErrorCode,
  error: string,
  details: Partial<Omit<ErrorResult, 'code' | 'error'>> = {},
): ErrorResult {
  const { category, retryable, action } = ERROR_CODES[code];
  return {
    error,
    code,
    ...(category !== undefined ? { category } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
    ...(action !== undefined ? { action } : {}),
    ...details,
  };
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/**
 * Shape an ordinary typed payload into a TEXT-ONLY {@link ToolResult}: strip
 * paging/token URLs (C3 / CC-PAGE-4) → redact values (C3) → structure-aware
 * truncate to `maxResultChars` (CC-MCP-4) → compact JSON. Never emits
 * `structuredContent` (CC-MCP-7). The input is never mutated.
 */
export function shapeResult(payload: unknown, options: ShapeOptions): ToolResult {
  const stripped = stripPagingAndTokens(payload);
  const redacted = options.redactor.redact(stripped);
  const text = renderWithBudget(
    redacted,
    options.maxResultChars,
    options.isError === true,
  );
  return buildResult(text, options.isError);
}

/** Whether {@link shapeResult} would leave part of `payload` out to fit the budget. */
export function exceedsBudget(payload: unknown, options: ShapeOptions): boolean {
  const redacted = options.redactor.redact(stripPagingAndTokens(payload));
  return compact(redacted).length > options.maxResultChars;
}

/**
 * Shape a SERVER-OWNED envelope (whoami / usage) into a {@link ToolResult} that
 * carries both the compact JSON text and a `structuredContent` field (CC-MCP-7).
 * The same structural strip + value redaction run (defense in depth), but the
 * envelope is deliberately NOT truncated: it is small and server-authored, and
 * trimming it would break validation against the tool's `outputSchema`.
 */
export function shapeEnvelope(
  payload: Readonly<Record<string, unknown>>,
  options: ShapeOptions,
): ToolResult {
  const stripped = stripPagingAndTokens(payload);
  const structured = asRecord(options.redactor.redact(stripped));
  const content: ToolTextContent[] = [{ type: 'text', text: compact(structured) }];
  return options.isError === undefined
    ? { content, structuredContent: structured }
    : { content, structuredContent: structured, isError: options.isError };
}

/**
 * Add `structuredContent` to a shaped success result: its own text, parsed, so a
 * cut applies to both. `defineTool` calls it for every tool with an
 * `outputSchema`. Errors, results that already carry the field, and text that is
 * not a JSON object pass through unchanged — a write that landed must not turn
 * into a failure here.
 */
export function mirrorStructured(result: ToolResult): ToolResult {
  if (result.isError === true || result.structuredContent !== undefined) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.content[0]?.text ?? '');
  } catch {
    return result;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return result;
  }
  return { ...result, structuredContent: parsed as Record<string, unknown> };
}

/**
 * Recursively remove Graph `paging` objects and neutralize every token-bearing
 * URL/field (C3 / CC-PAGE-4). Returns a fresh structural clone — the input is
 * never mutated — and is cycle-safe (a back-edge collapses to `[CIRCULAR]`).
 * Exported so other `mcp` code and tests can reuse the strip in isolation.
 */
export function stripPagingAndTokens(value: unknown): unknown {
  return stripValue(value, new WeakSet<object>(), 0);
}

// ---------------------------------------------------------------------------
// Structural token/paging strip
// ---------------------------------------------------------------------------

function stripString(input: string): string {
  return input.replace(ACCESS_TOKEN_IN_STRING, `access_token=${STRIPPED_TOKEN}`);
}

/**
 * Write one own property onto the clone.
 *
 * `out[key] = v` is wrong for exactly one key: `__proto__` is an accessor on
 * `Object.prototype`, so a plain assignment re-parents the clone instead of
 * storing the field. `JSON.parse` produces `__proto__` as an ordinary own data
 * property, which means Graph — or anything upstream of it — can hand the
 * shaper a record whose `__proto__` value is a normal object. The clone would
 * then silently lose a key the operator was told they were reading, and every
 * later `in` test on that clone would start consulting a prototype chosen by
 * the payload. Defining the property keeps it a plain field on a plain object.
 */
function setOwn(out: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(out, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    return;
  }
  out[key] = value;
}

/**
 * Read one property without letting a hostile or merely broken accessor take
 * the whole response down. The key survives with a marker for its value, so the
 * shape of what Graph returned is still legible.
 */
function readOwn(obj: Record<string, unknown>, key: string): unknown {
  try {
    return obj[key];
  } catch {
    return UNREADABLE;
  }
}

/**
 * Clone `value`, stripping paging and tokens — and, just as importantly,
 * returning something `JSON.stringify` will accept. `src/core/http.ts` hands
 * back `data as T`, a cast and never a validation, so this walk is where the
 * payload stops being a hope and starts being a known-serializable structure:
 * a `bigint` becomes its digits rather than a thrown `TypeError`, functions and
 * symbols are dropped the way `JSON.stringify` would drop them (which also
 * disposes of a `toJSON` that throws), and an accessor that throws costs its
 * own key instead of the whole result.
 */
function stripValue(value: unknown, ancestors: WeakSet<object>, depth: number): unknown {
  if (typeof value === 'string') return stripString(value);
  // `JSON.stringify` throws on a bigint rather than skipping it; its digits are
  // the only lossless rendering that survives a JSON round-trip.
  if (typeof value === 'bigint') return `${value}`;
  // Dropped rather than kept: `JSON.stringify` omits both, and carrying a
  // function through the clone is what lets a throwing `toJSON` reach the
  // serializer and take the response with it.
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value === null || typeof value !== 'object') return value;

  // Leaf object types: kept by value, never structurally walked.
  if (value instanceof Date) return new Date(value.getTime());
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;

  // Leaves above are kept at any depth; only further DESCENT stops here, so the
  // cut costs a subtree and never a stripped token.
  if (depth >= MAX_DEPTH) return TRUNCATED;

  // `ancestors` holds the nodes on the current walk, so a back-edge (true cycle)
  // is broken while a shared acyclic node is simply re-walked (safe: re-cloned).
  if (ancestors.has(value)) return CIRCULAR;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      // Element by element through `readOwn`: `map` reads each index itself, so
      // one throwing index accessor threw out of the strip and cost the whole
      // result (and, via the journal, the whole record) instead of one element.
      // A hostile `length` is clamped the way `map` would clamp it.
      const arr = value as unknown as Record<string, unknown>;
      const length = readOwn(arr, 'length');
      const n =
        typeof length === 'number' && length > 0
          ? Math.min(Math.floor(length), 2 ** 32 - 1)
          : 0;
      const out: unknown[] = [];
      for (let i = 0; i < n; i += 1) {
        out.push(stripValue(readOwn(arr, String(i)), ancestors, depth + 1));
      }
      return out;
    }
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    let keys: string[];
    try {
      keys = Object.keys(obj);
    } catch {
      // A Proxy may refuse even to enumerate. Dropping the contents is lossy;
      // throwing here would cost the operator the whole call.
      keys = [];
    }
    for (const key of keys) {
      if (key === PAGING_KEY) continue; // drop the paging object wholesale
      const raw = readOwn(obj, key);
      if (TOKEN_KEYS.has(key) && typeof raw === 'string') {
        setOwn(out, key, STRIPPED_TOKEN); // token-bearing field
        continue;
      }
      setOwn(out, key, stripValue(raw, ancestors, depth + 1));
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

// ---------------------------------------------------------------------------
// Structure-aware truncation
// ---------------------------------------------------------------------------

/**
 * A reducible array slot. Trimming happens IN PLACE (the array object keeps its
 * identity) rather than by writing a fresh `slice` into the parent, because the
 * child sites collected from inside it hold setters that close over this exact
 * object: replacing it would detach every one of them, so a later string drop
 * inside a RETAINED element would write into an orphan and change nothing in the
 * rendered output. The snapshot the prefix search restores from is taken when
 * the array's turn comes, not here — see {@link reduceToBudget}.
 */
interface ArraySite {
  readonly arr: unknown[];
  readonly size: number;
}

/**
 * A reducible large-string slot: its length plus a setter into its parent.
 * `replacement`, when present, is written instead of the `[dropped N chars]`
 * marker — see {@link collectSites} for the one slot that carries it.
 */
interface StringSite {
  readonly len: number;
  readonly set: (v: unknown) => void;
  readonly replacement?: string;
}

function droppedMarker(site: StringSite): string {
  return site.replacement ?? `[dropped ${site.len} chars]`;
}

interface Reduction {
  readonly root: unknown;
  readonly items: number;
  readonly fields: number;
  /** Taint warnings swapped for their short form — no data lost. */
  readonly shortened: number;
  readonly hard: boolean;
}

/**
 * Compact JSON that cannot throw. {@link stripValue} has already made the clone
 * serializable, so the fallback should be unreachable — but it runs on the last
 * line before the result leaves the process, and a shaper that throws here
 * hands the operator a crash in place of the answer they asked for. A sentinel
 * that says which call produced nothing is strictly more useful than a stack.
 */
function compact(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'null';
  } catch {
    return '{"_unserializable":"the result could not be rendered as JSON"}';
  }
}

function measure(value: unknown): number {
  return compact(value).length;
}

/**
 * Render `value` as compact JSON, structure-aware-truncating to `budget` chars
 * when needed (CC-MCP-4). Assumes `value` is already stripped + redacted (and
 * therefore JSON-safe, with cycles broken).
 */
function renderWithBudget(value: unknown, budget: number, isError: boolean): string {
  const full = compact(value);
  if (full.length <= budget) return full;

  const rows = !isError && hasCursor(value) ? pageRows(value) : undefined;
  const reserve = rows === undefined ? NOTE_RESERVE : NOTE_RESERVE + PAGING_RESERVE;
  const effectiveBudget = Math.max(0, budget - reserve);
  // Read before the reduction, which trims the rows array in place.
  const total = rows?.length ?? 0;
  const { root, items, fields, shortened, hard } = reduceToBudget(
    value,
    effectiveBudget,
    isError ? ERROR_ANCHOR_KEYS : ANCHOR_KEYS,
  );
  const paged = rows !== undefined && (items > 0 || hard);
  const note = buildNote(budget, { items, fields, shortened, hard }, isError, paged);
  const body = paged ? withdrawCursor(root, hard ? 0 : rows.length, total) : root;
  if (!isError && (items > 0 || hard)) markTruncated(body);
  return compact(withNote(body, note));
}

/** The last page of a listing says `truncated: false`; not once rows were cut. */
function markTruncated(body: unknown): void {
  const record = asRecord(body);
  if (record['truncated'] === false) record['truncated'] = true;
}

/** Whether `value` is a listing result that offers a further page. */
function hasCursor(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const cursor = (value as Record<string, unknown>)[CURSOR_KEY];
  return typeof cursor === 'string' && cursor.length > 0;
}

/**
 * The rows of a listing result: its largest top-level list, whether bare or
 * wrapped in one list-level taint envelope (`{__tainted, content: [...]}`).
 */
function pageRows(result: Record<string, unknown>): readonly unknown[] {
  let rows: readonly unknown[] = [];
  let size = -1;
  for (const value of Object.values(result)) {
    const list: unknown = isTainted(value) ? value.content : value;
    if (!Array.isArray(list)) continue;
    const listSize = measure(list);
    if (listSize > size) {
      rows = list;
      size = listSize;
    }
  }
  return rows;
}

/**
 * Take the cursor off a listing that lost items to the budget (AUX-02). Graph
 * returns one cursor per page, so it resumes past the dropped items and an agent
 * that follows it loses them without knowing. Repeating the same page with a
 * `limit` that fits yields a cursor that does not.
 */
function withdrawCursor(
  root: unknown,
  kept: number,
  total: number,
): Record<string, unknown> {
  const rest = { ...asRecord(root) };
  delete rest[CURSOR_KEY];
  // Every row kept means the loss was inside a row or beside the list: the same
  // limit would lose it again, so ask for fewer.
  const limit = Math.max(1, kept < total ? kept : Math.floor(total / 2));
  const advice =
    `Kept ${kept} of ${total} items to fit the result budget; nextCursor was removed ` +
    'because it would skip the rest. To continue without a gap, repeat this call with ' +
    `the same \`after\` and limit:${limit}.`;
  const notes: unknown = rest['notes'];
  return {
    ...rest,
    truncated: true,
    notes: [...(Array.isArray(notes) ? (notes as unknown[]) : []), advice],
  };
}

function collectSites(
  value: unknown,
  set: (v: unknown) => void,
  seen: WeakSet<object>,
  arrays: ArraySite[],
  strings: StringSite[],
  depth = 0,
): void {
  if (typeof value === 'string') {
    if (value.length > BIG_STRING_THRESHOLD) strings.push({ len: value.length, set });
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    const arr = value as unknown[];
    arrays.push({ arr, size: measure(arr) });
    arr.forEach((item, index) => {
      collectSites(
        item,
        (nv) => {
          // The prefix search shortens this array in place, so an index past the
          // retained prefix no longer exists. Writing to it would re-grow the array
          // with a hole — `null` in the rendered JSON, and a longer result than the
          // budget the drop was meant to buy.
          if (index < arr.length) arr[index] = nv;
        },
        seen,
        arrays,
        strings,
        depth + 1,
      );
    });
    return;
  }

  const obj = value as Record<string, unknown>;
  const envelope = isTainted(value);
  const root = depth === 0;
  for (const key of Object.keys(obj)) {
    const item = obj[key];
    // Never replaced by a `[dropped N chars]` marker: the model would send that
    // back as `after`. The cursor is either whole or withdrawn.
    if (root && key === CURSOR_KEY) continue;
    // A taint envelope's warning is the longest string in most small results,
    // so it was the first thing the large-field lever dropped — delivering the
    // untrusted content it guards with nothing left saying it is untrusted.
    // Shrinking a result must not cost its security label: the warning is
    // shortened to a fixed form, never dropped.
    if (envelope && key === 'warning' && typeof item === 'string') {
      if (item.length > TAINT_WARNING_SHORT.length) {
        strings.push({
          len: item.length,
          set: (nv) => {
            obj[key] = nv;
          },
          replacement: TAINT_WARNING_SHORT,
        });
      }
      continue;
    }
    collectSites(
      item,
      (nv) => {
        obj[key] = nv;
      },
      seen,
      arrays,
      strings,
      depth + 1,
    );
  }
}

/**
 * Reset `arr` in place to the first `n` elements of its snapshot. In place, not a
 * fresh array, so the setters that child sites closed over keep pointing at the
 * live node (see {@link ArraySite}); restoring from `original` is what lets the
 * prefix search walk back up after overshooting.
 */
function setPrefix(arr: unknown[], original: readonly unknown[], n: number): void {
  arr.length = 0;
  for (let i = 0; i < n; i += 1) arr.push(original[i]);
}

function reduceToBudget(
  value: unknown,
  budget: number,
  anchors: readonly string[],
): Reduction {
  let root = value;
  const arrays: ArraySite[] = [];
  const strings: StringSite[] = [];
  collectSites(
    root,
    (nv) => {
      root = nv;
    },
    new WeakSet<object>(),
    arrays,
    strings,
  );

  let items = 0;
  let fields = 0;
  let shortened = 0;
  // A site with a `replacement` is a taint warning being shortened, not data
  // being dropped: counting it as a "large field" told the model content was
  // missing and sent it to re-query for what it already had.
  const count = (site: StringSite): void => {
    if (site.replacement !== undefined) shortened += 1;
    else fields += 1;
  };

  // Lever 0: a string leaf longer than the whole budget can never be rendered,
  // whatever else is cut, so dropping it first costs nothing that could have
  // survived. Leaving it to lever 2 lets lever 1 empty every array it shares the
  // result with first: one post longer than the budget wiped its whole page (and
  // `nextCursor` then resumed past all of it), and one long preview summary cost
  // the warnings the model must read before applying.
  const dropped = new Set<StringSite>();
  for (const site of strings) {
    if (site.len <= budget) continue;
    if (measure(root) <= budget) break;
    const before = measure(root);
    site.set(droppedMarker(site));
    dropped.add(site);
    if (measure(root) < before) count(site);
  }

  // Lever 1: trim arrays, biggest first, each to the largest prefix that fits.
  arrays.sort((a, b) => b.size - a.size);
  for (const site of arrays) {
    if (measure(root) <= budget) break;
    const { arr } = site;
    // Snapshot NOW, not at collection time: lever 0 writes its marker straight
    // into the array slot when the oversized string is a direct element, and a
    // snapshot taken before that restores the full string on the first probe —
    // no prefix containing it fits, so the whole list was emptied around a
    // string that had already been dropped.
    const original = arr.slice();
    const before = measure(root);
    let lo = 0;
    let hi = original.length;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      setPrefix(arr, original, mid);
      if (measure(root) <= budget) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    setPrefix(arr, original, best);
    // Sorting biggest-first means an outer array is trimmed before the arrays
    // nested in its tail, and those are no longer part of `root` at all. Trimming
    // one is harmless but counting it would inflate the note with items the caller
    // never lost here — so only a reduction the rendered root actually felt counts.
    if (original.length > best && measure(root) < before) items += original.length - best;
  }

  // Lever 2: drop oversized string leaves (never a mid-string cut).
  if (measure(root) > budget) {
    strings.sort((a, b) => b.len - a.len);
    for (const site of strings) {
      if (measure(root) <= budget) break;
      if (dropped.has(site)) continue;
      const before = measure(root);
      site.set(droppedMarker(site));
      // Same honesty guard as above: a string that lived in a dropped array tail is
      // already gone from the output, so replacing it is a no-op worth no mention.
      if (measure(root) < before) count(site);
    }
  }

  // Final guard: pathological payload (no reducible arrays/strings). Replace the
  // body with a short sentinel so the rendered size stops tracking the input's:
  // what survives is the sentinel plus the note, which `NOTE_RESERVE` covers for
  // every budget `FB_MAX_RESULT_CHARS` can hold.
  let hard = false;
  if (measure(root) > budget) {
    root = salvageScalars(
      root,
      {
        dropped: 'payload exceeded FB_MAX_RESULT_CHARS after structural reduction',
      },
      budget,
      anchors,
    );
    hard = true;
  }

  return { root, items, fields, shortened, hard };
}

/**
 * Build the final-guard body: the sentinel, plus as many of the reduced root's
 * top-level scalar fields as still fit: the anchors, then smallest first.
 *
 * Every thrown error reaches the model through this shaper, and its record is
 * exactly the shape the other levers cannot touch — a dozen short scalars, no
 * array, no string past {@link BIG_STRING_THRESHOLD}. Replacing the whole record
 * with a sentinel handed the model an error with no `category`, `retryable` or
 * `nextTool`: nothing to decide a retry on. Those are the smallest fields in the
 * record, so smallest-first keeps them. A taint envelope is never salvaged
 * piecemeal: its `content` must not outlive its `warning`.
 */
function salvageScalars(
  reduced: unknown,
  sentinel: Record<string, unknown>,
  budget: number,
  anchors: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...sentinel };
  if (reduced === null || typeof reduced !== 'object' || Array.isArray(reduced))
    return out;
  if (isTainted(reduced)) return out;
  const obj = reduced as Record<string, unknown>;
  const rank = (key: string): number => {
    const index = anchors.indexOf(key);
    return index === -1 ? anchors.length : index;
  };
  const candidates = Object.keys(obj)
    .filter((key) => !(key in out))
    .map((key) => ({ key, value: obj[key] }))
    .filter(
      ({ value }) =>
        value === null ||
        typeof value === 'number' ||
        typeof value === 'boolean' ||
        typeof value === 'string',
    )
    .map((c) => ({ ...c, size: measure({ [c.key]: c.value }) }))
    .sort((a, b) => rank(a.key) - rank(b.key) || a.size - b.size);
  for (const { key, value } of candidates) {
    setOwn(out, key, value);
    if (measure(out) > budget) {
      delete out[key];
      // Sorted smallest-first, so nothing after this fits either — unless this
      // was an anchor, which is tried whatever its size.
      if (!anchors.includes(key)) break;
    }
  }
  return out;
}

function buildNote(
  budget: number,
  { items, fields, shortened, hard }: Omit<Reduction, 'root'>,
  isError: boolean,
  paged: boolean,
): string {
  const head = `Result truncated to fit FB_MAX_RESULT_CHARS=${budget}:`;
  if (items === 0 && fields === 0 && !hard && shortened > 0) {
    return `${head} shortened ${shortened} untrusted-content warning(s); no data was dropped.`;
  }
  const parts: string[] = [];
  if (items > 0) parts.push(`${items} list item(s)`);
  if (fields > 0) parts.push(`${fields} large field(s)`);
  const what = parts.length > 0 ? parts.join(' and ') : 'content';
  // Kept short: every word here comes out of NOTE_RESERVE, and a hard cut has
  // replaced the body the warnings sat in anyway. A paged result says it in
  // `dropped` and already carries the cursor note, so the smallest budget holds.
  const tail = hard
    ? paged
      ? ''
      : ' Result exceeded the budget even after reduction.'
    : shortened > 0
      ? ` Warnings shortened: ${shortened}.`
      : '';
  // Never "paginate to see the rest": a `nextCursor` resumes after the page Graph
  // returned, not after the prefix kept here, so what was dropped is not on the
  // next page — the advice would send the model past it believing it had seen it.
  // An error result is not a listing: there is no query to narrow and no page
  // to re-request — re-running the call narrower returns the same refusal, not
  // the text cut here. What is true is that the fields kept still decide the
  // next step, and only a larger budget shows the rest.
  const advice = isError
    ? ' Error result: act on the fields kept here; a larger FB_MAX_RESULT_CHARS shows the rest.'
    : items > 0
      ? ' Dropped list items are not on the next page: re-request with a smaller limit to see them.'
      : ' Narrow the query to see the rest; the next page does not repeat what was dropped.';
  return `${head} dropped ${what}.${advice}${tail}`;
}

/** Attach the truncation note without invalidating the JSON (append a field / wrap). */
function withNote(value: unknown, note: string): unknown {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    let key = TRUNCATION_KEY;
    while (key in obj) key = `${key}_`;
    return { ...obj, [key]: note };
  }
  return { data: value, [TRUNCATION_KEY]: note };
}

// ---------------------------------------------------------------------------
// Render helpers
// ---------------------------------------------------------------------------

function buildResult(text: string, isError?: boolean): ToolResult {
  const content: ToolTextContent[] = [{ type: 'text', text }];
  return isError === undefined ? { content } : { content, isError };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  // The envelope input is constrained to a record; this guards the redactor's
  // `unknown` return type without silently dropping a non-record value.
  return { value };
}
