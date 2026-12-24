# L2.moderation → integrator

1. **`npm run check` fails on this branch until `scripts/smoke/client.mjs` changes.** The failing
   test is `smoke-rehearsal.test.js`, "the full harness passes against the fake Graph". `applyWrite`
   (line 430) sends `confirm_token` only when the preview says `tier: "irreversible"`.
   `facebook_reply_to_comment` is now outbound. In `moderation/reply-and-delete` the nested reply
   (step 4) comes after `facebook_get_comment` (step 3), so the server asks for a confirmation the
   client does not send. In a scratch copy the rehearsal passed (9 of 9) with the condition below.
   `spend` stays excluded. Other lanes that set `outbound: true` can hit the same thing.

   ```js
   preview.tier === 'irreversible' ||
     (preview.tier === 'reversible' &&
       preview.warnings?.some((w) =>
         w.startsWith('Untrusted user-generated content has entered this session'),
       ));
   ```

2. **`PRIVACY.md:87`** says the journal quotes up to 300 characters of private and public reply
   text. New entries hold the target, the length and a 16-character SHA-256 digest. Older entries
   still hold the text.
3. **Old tool names in text:** `facebook_private_reply` in `docs/runbooks/operator-window.md` (5
   places), and both old names in `scripts/smoke/smokes/moderation.smoke.mjs`. They work as
   aliases until 2.0.
4. **`scripts/smoke/sweepers/comments.sweep.mjs:116`** still finds marked comments, through
   `comment.message`. Its comment describes the old shape.
