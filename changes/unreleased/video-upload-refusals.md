### Fixed

- **`facebook_create_video_post` respects explicit refusals during local uploads.** A declined reservation sends no bytes. A bare `false` on a chunk retries from the same position, while a refusal that also claims progress stops before publishing. A declined finish reports `accepted: false` and keeps the reserved video ID for verification even if the reply names another video.
