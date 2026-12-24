# L2.moderation → L2.messages

`facebook_private_reply` is now `facebook_send_private_reply`. The old name keeps working, so
nothing is broken. These lines in your files still use it:

- `src/api/messaging.ts:95`: `MESSAGE_TAG_GUIDANCE`, which users see. The assertion in
  `src/api/messaging.test.ts:782` changes with it.
- `src/tools/messages.ts:1026` and `src/tools/message-attachment.ts:2`: comments.
