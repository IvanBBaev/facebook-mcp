### Fixed

- **Activity scans keep the previous mark when a page cannot be completed.** Missing or repeated cursors, unreadable rows, an incomplete recent-post list and failed comment reads on individual posts no longer cause `facebook_get_activity_since` to advance past unseen activity. A complete section can advance independently. If a budget runs out, `postsScanned` counts only distinct posts whose comments were requested.
