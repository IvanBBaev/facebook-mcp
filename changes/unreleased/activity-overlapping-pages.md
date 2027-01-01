### Fixed

- **Overlapping activity pages no longer inflate unread totals.** `facebook_get_activity_since` counts each conversation and each comment on a post once. Repeated rows no longer use up the item limit or block the activity mark when the scan completes.
