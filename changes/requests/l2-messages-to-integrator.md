# Request: L2.messages → integrator — text about sends that is no longer complete

`facebook_send_message` is `irreversible` now (SD-1): every send needs a human's approval.

1. **`SECURITY.md`**, "Tiered plan-and-apply write gating": "**irreversible (delete) and spend
   (ads)**" names only deletes. Write "irreversible (a delete, a direct message)". In "Comment and
   inbox sessions" add: "Every `facebook_send_message` asks a human, whatever was read before."
2. **`README.md`**, Known limitations / "Plan-and-apply write gating": "sending a DM" is listed among
   the writes that additionally need a `plan_id`. Move it to the irreversible ones, which need the
   out-of-band confirmation.
3. **`docs/runbooks/operator-window.md`**, Step 2: between items 4 and 5 the client now shows a
   prompt, or the apply is refused until `confirm_token` is given. The preview also shows the
   recipient's name and the text; say so in item 2.
4. **`docs/runbooks/onboarding.md`**, the `confirmation_denied` row: add "or a direct message".
5. **`src/testing/harness/messages.ts`**: the comment on `ALWAYS_CONFIRMS` says these suites never
   reach a high-consequence apply. They do now (every send).
