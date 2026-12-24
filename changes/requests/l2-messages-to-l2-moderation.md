# Request: L2.messages → L2.moderation — `src/tools/saved-replies.ts`

1. The comment above `DELETE_ANNOTATIONS` still says "not destructive". L2.messages flipped only the
   two `destructiveHint` values, as agreed with the integrator; the comment is yours.
2. `facebook_private_reply` can use `isThreadOwnerError` and `THREAD_OWNER_ACTION`
   (`src/api/thread-owner.ts`) for the same refusal. The signature is not confirmed live.
