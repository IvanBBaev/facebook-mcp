### Added

- **`fields` of `facebook_list_posts`, `facebook_get_post` and `facebook_list_reels` takes an array**, such as `["id","message"]`.
- **`facebook_list_stories` returns the `window` it read**, and its `since` / `until` follow the rule of the other tools: `since` is inclusive, `until` is exclusive.
- **`facebook_get_activity_since` accepts a plain date in `since`** (midnight UTC).
- **`facebook_list_stories` and `facebook_list_albums` declare an output schema** and return `structuredContent`.
- **The advice in reader results is also a list, `notes`.** The joined `note` is still there and is deprecated; its parts are now separated by `"; "`.

### Changed

- **BREAKING: `facebook_get_activity_since` has one untrusted-content envelope per section instead of one per row.** `comments.items[]` is now `comments.items.content[]`, and `conversations.items[]` is now `conversations.items.content[]`. In each row the rendered string `untrusted` is replaced by the fields `author` and `message` (comments) or `snippet` and `participantNames` (conversations).
- **BREAKING: `facebook_list_posts` and `facebook_list_reels` wrap the whole list when `fields` brings in text the Page did not write**, such as comments, attachments or tags. The rows are then in `posts.content[]` or `reels.content[]`, where each such field of each row used to have its own envelope. Lists of the Page's own text only are still plain arrays, and the "feed" and "tagged" edges have not changed.
- **BREAKING: the error of a failed section in `facebook_get_activity_since` uses the error codes of the other results.** `comments.error.code`, `conversations.error.code` and `comments.postErrors[].code` are strings (`graph_error`, `request_failed`) and Facebook's number is in `graphCode`. Read `graphCode` where you compared `code` with a number.
- **`facebook_list_posts` repeats what it does not list (Reels, scheduled posts, drafts) only when the listing ends or is empty**, not on every page.
- **`facebook_list_stories` refuses equal `since` and `until`**, because that window is empty.
- **An argument that a reader tool or `facebook_get_activity_since` refuses before asking Facebook answers `code: "invalid_arguments"` with the argument in `issues`.** A refused `since` of `facebook_get_activity_since` used to look like a Graph error 100.

### Deprecated

- **`fields` as a comma-separated string**, and **`since` / `until` of `facebook_list_stories` as Unix seconds or without an offset.** Both still work in 1.x and add a note to the result.
