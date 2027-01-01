### Fixed

- **Page video uploads stop when recovery reports an expired or failed video.** A stale byte count can no longer trigger another chunk or finish the upload. The error identifies the video and the session retains its last confirmed position. A late receipt or an explicit retry cannot reopen that session.
