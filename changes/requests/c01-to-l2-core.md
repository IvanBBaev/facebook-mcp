# Request: C01 → L2.core — adopt the unified error envelope in `facebook_whoami`

**File:** `src/tools/core.ts` (lane `core`), with `src/tools/core.test.ts`.

**Change.**

1. In `whoamiOutputSchema.graphError`, accept the C01 identity: `code` becomes a
   string (`ErrorCode`, `src/mcp/result.ts`) and Graph's number moves to an
   optional `graphCode: z.number()`. Add the optional classification fields that
   should be shown (`category`, `retryable`, `action`, `nextTool`,
   `retryAfterMs`); the advertised schema is strict, so a field that is not
   declared makes the result invalid.
2. Build it from `graphErrorResult(err)` (`src/tools/shared.ts`) instead of the
   deprecated `graphErrorFields(err)`.
3. Update the `graphError` assertion in `core.test.ts` and the `tools/list`
   goldens.

**Reason.** The board row for C01 asks `graphErrorFields` itself to return the new
shape. It cannot: `facebook_whoami` puts its return value straight into
`structuredContent`, and the advertised output schema requires a numeric `code`
and forbids any other key, so a client would reject the result. C01 therefore
leaves `graphErrorFields` unchanged (deprecated) and adds `graphErrorResult`.

`src/tools/posts/errors.ts` (L2.posts) is the only other caller, for Story and
Reel failures. Once both have moved, C01b can delete `graphErrorFields` and the
exception noted in `docs/error-catalog.md` (text in `scripts/gen-metadata.mjs`).
