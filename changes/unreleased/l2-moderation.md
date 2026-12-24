### Added

- **`facebook_send_private_reply` and `facebook_set_comment_visibility` are the new names of `facebook_private_reply` and `facebook_hide_comment`.** The arguments are unchanged. A private reply sent under the old name still counts for the one-reply check.
- **The approval of a moderation write shows what it acts on.** `facebook_delete_comment` shows the author, time and an excerpt of up to 10 comments. `facebook_send_private_reply` shows the comment or post it answers. The free-text tools show the text and the attachment URL they will send. A delete preview makes up to 10 more reads for this; a read that fails does not stop the preview.
- **`facebook_triage_comments` accepts a plain date in `since`** (midnight UTC) and returns the `window` it read. Its result, like that of `facebook_get_comment`, now has both `notes` and the deprecated `note`.
- **`facebook_delete_comment` and `facebook_send_private_reply` declare an output schema** and return `structuredContent`.

### Changed

- **BREAKING: lists of comments have one untrusted-content envelope instead of one per comment.** `facebook_list_comments`: `comments[]` is now `comments.content[]`. `facebook_triage_comments`: `items[]` is now `items.content[]`. `facebook_get_comment`: `comment.replies[]` is now `comment.replies.content[]`. In each row the text moved from the rendered string `content` to the fields `author` and `message`. The text of the single comment in `facebook_get_comment` stays in `comment.content`. A page of 100 short comments no longer spends most of its size on repeated warnings.
- **BREAKING: once the session has read untrusted content, the free-text tools need a confirmation outside the model.** This covers `facebook_reply_to_comment`, `facebook_comment_on_post`, `facebook_edit_comment` and `facebook_reply_and_hide_comment`, which now take `confirm_token`. Without a client that can ask you, set `FB_CONFIRM_TOKEN`. The preview of `facebook_edit_comment`, and that of `facebook_comment_on_post` on another author's post, quote untrusted text, so they always lead to a confirmation. Hide, like and block are not affected.
- **`facebook_edit_comment` and `facebook_set_moderation_settings` have `destructiveHint: true`**, because they overwrite existing content. A client may now ask before it runs them.
- **The preview `summary` of a reply, comment or private reply gives the length of the text, not the text.** The text is in `evidence`.

### Deprecated

- **`facebook_private_reply` and `facebook_hide_comment`.** The old names keep working in 1.x; use the new ones.

### Fixed

- **A refused argument of `facebook_set_moderation_settings` is no longer reported as Graph error 100.** Facebook was not called; the code is now `request_failed`. The argument refusals of `facebook_send_private_reply` have the same code instead of `tool_error`.

### Security

- **The write journal no longer stores the text of replies, comments and private replies (LEG-02).** An entry keeps the target, the length and a short digest. Entries written before this release are not changed.
- **A post edited between the preview and the apply of `facebook_comment_on_post` no longer has its text quoted outside the untrusted-content envelope.**
