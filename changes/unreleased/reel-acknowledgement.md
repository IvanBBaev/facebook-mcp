### Fixed

- **`facebook_create_reel` stops before publishing when an upload offset cannot be read.** A valid fallback position still works. A `false` response retries the refused bytes on the current upload.
- A finish response identifying a different upload leaves the Reel unconfirmed. Verify the original video before trying again.
- The uploader now checks the video named on a chunk acknowledgement or resume position before accepting its progress.
- A video-upload path naming a different Reel stops the transfer before any bytes are sent.
- A blank post ID alone or a response naming another video leaves a Page story unconfirmed. Verify the original story before publishing again.
