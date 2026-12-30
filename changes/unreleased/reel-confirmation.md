### Fixed

- **`facebook_create_reel` reports an uncertain publish when the final response contains only a malformed post ID.** Check the returned video ID before trying again. The tool never repeats the publish step automatically.
