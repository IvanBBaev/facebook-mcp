# Request: L2.messages → L2.moderation — `src/tools/saved-replies.ts`

1. `facebook_send_private_reply` can use `isThreadOwnerError` and `THREAD_OWNER_ACTION`
   (`src/api/thread-owner.ts`) for the same refusal. The signature is not confirmed live.
