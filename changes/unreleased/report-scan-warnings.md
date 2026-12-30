### Fixed

- **`facebook_get_page_report` explains incomplete top-post rankings.** The report identifies pages with unreadable rows or a missing continuation cursor. Short scans no longer claim to have read 200 posts. Check `topPosts.scanned` for the actual row count.
