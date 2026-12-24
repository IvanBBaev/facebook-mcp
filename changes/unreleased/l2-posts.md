### Added

- **The approval of a publishing write shows what it publishes (SEC-03).** The preview and the approval prompt of the create tools show the Page, when the post becomes public, the text, and every link, photo or video. `facebook_update_post` shows the new text, or the text of the post it releases. `facebook_delete_post` shows the state, the time and an excerpt of the post. No extra read is made for this.
- **`facebook_create_story` and `facebook_delete_post` declare an output schema** (the write envelope) and return `structuredContent`.
- **Every refusal of the `posts` tools has a string `code`**, like all other errors, beside the existing `reason`, `field` and `hint`. A refused argument is `invalid_arguments` with `issues`.

### Changed

- **BREAKING: once the session has read untrusted content, a write that reaches the public needs a preview and a confirmation outside the model (SEC-01).** This covers publishing or scheduling a post, photo, video or Reel, `publish_now`, `reschedule`, and an edit of a post's text. A draft is covered only when it gives Meta a URL to fetch. These tools now take `confirm_token`; without a client that can ask you, set `FB_CONFIRM_TOKEN`. Hiding and pinning are not affected. The preview that deletes a published post quotes its text as untrusted content, so it counts as reading it.
- **BREAKING: `code` of a failed Story or Reel is a string.** Graph's number is in `graphCode`. A Story or Reel that may be live has the code `ambiguous_write`.
- **BREAKING: `facebook_list_scheduled_posts` leaves `nextCursor` out on the last page** instead of returning `null`. Its result has `notes` beside the deprecated `note`.
- **`facebook_create_story` has `destructiveHint: true`** (OD-7), because a story cannot be deleted here. A client may now ask before it runs the tool.

### Fixed

- **A refused confirmation no longer tells the agent to preview again.** A new preview is a new plan, so a one-time code issued for the first plan did not match. The hint now says to repeat the same call with the same `plan_id`.
