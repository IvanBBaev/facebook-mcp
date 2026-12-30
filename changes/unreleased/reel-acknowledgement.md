### Fixed

- **`facebook_create_reel` stops before publishing when an upload offset cannot be read.** A valid fallback position still works. A `false` response retries the refused bytes on the current upload.
