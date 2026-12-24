### Added

- **Reports that survive Meta's metric renames.** Every insights tool and `facebook_get_page_report` now also returns `stable`: the same figures under keys this server owns (`views`, `viewers`, `engagements`, `followers`, `follows`, `clicks`, `plays`, …), each with the Graph metric it came from (`source_metric`) and a `status` of `ok`, `empty` or `removed`. When Meta renames or removes a metric, the key stays and only its source or status changes. All existing fields are unchanged. No mapping has been checked against the live API yet, so every entry says `unverified: true`. See [`docs/insights-schema.md`](docs/insights-schema.md).
- **`facebook_get_page_insights`, `facebook_get_reel_insights`, `facebook_get_page_report` and `facebook_get_posts_insights` declare an output schema** and return `structuredContent`.
- **The insights `window` says `until_inclusive: false`**, the form all tools use to state that `until` is exclusive.

### Changed

- **`facebook_page_insights` is now `facebook_get_page_insights`, and `facebook_reel_insights` is now `facebook_get_reel_insights`.** The old names keep working as deprecated aliases.
- **BREAKING: the error of one post in `facebook_get_posts_insights` and `facebook_get_page_report` uses the error codes of the other results.** `posts[].error.code`, `topPosts.error.code` and `topPosts.items[].insightsError.code` are strings (`graph_error`, `request_failed`, `invalid_arguments`) and Facebook's number is in `graphCode`. Read `graphCode` where you compared `code` with a number.
- **A date or post ID that an insights tool refuses before asking Facebook answers `code: "invalid_arguments"` with the argument in `issues`**, where it used to look like a Graph error 100.

### Deprecated

- **`facebook_post_insights` is removed in 1.0.** Use `facebook_get_posts_insights` with `post_ids: ["<id>"]`. It is not an alias, because the new tool takes a list of posts and returns lifetime totals only.
