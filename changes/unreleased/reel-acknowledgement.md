### Fixed

- **`facebook_create_reel` stops before publishing when an upload offset cannot be read.** A valid fallback position still works. A `false` response retries the refused bytes on the current upload.
- A finish response identifying a different upload leaves the Reel unconfirmed. Verify the original video before trying again.
