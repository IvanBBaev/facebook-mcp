### Fixed

- **`facebook_get_posts_insights` reads each recent post once.** When `latest` receives the same post ID more than once, the table keeps its first position and timestamp and skips the duplicate request.
