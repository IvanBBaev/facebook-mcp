### Fixed

- **`facebook_list_stories` keeps the page when a creation time is unreadable.** An out-of-range timestamp no longer hides other stories or their pagination cursor. The affected story keeps its other fields and omits `createdTime` when the timestamp is invalid or has no time zone.
